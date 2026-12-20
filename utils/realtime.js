const Ably = require('ably');
const Booking = require('../models/Booking');
const Contact = require('../models/Contact');
const VehicleRegistration = require('../models/VehicleRegistration');

const STAFF_NOTIFICATIONS_CHANNEL = 'staff-notifications';
const PUBLISH_TIMEOUT_MS = 2500;
const PRESENCE_TIMEOUT_MS = 2000;

let cachedAblyRest = null;
let cachedApiKey = null;

/**
 * Returns a reused Ably.Rest client when ABLY_API_KEY is configured, or null otherwise.
 * Safe for Vercel Serverless warm-instance reuse.
 */
function getAblyRest() {
    const apiKey = (process.env.ABLY_API_KEY || '').trim();
    if (!apiKey) {
        return null;
    }

    if (!cachedAblyRest || cachedApiKey !== apiKey) {
        cachedAblyRest = new Ably.Rest({ key: apiKey });
        cachedApiKey = apiKey;
    }

    return cachedAblyRest;
}

function isRealtimeConfigured() {
    return Boolean((process.env.ABLY_API_KEY || '').trim());
}

/**
 * Computes authoritative unread notification & sidebar badge counts directly from MongoDB.
 * Preserves existing shared-read business semantics (Booking.isViewed & Contact.status === 'new').
 */
async function getStaffNotificationCounts() {
    const [unviewedBookings, unreadContacts, pendingRegistrations, unpickedLeads] = await Promise.all([
        Booking.countDocuments({ isViewed: false }),
        Contact.countDocuments({ status: 'new' }),
        VehicleRegistration.countDocuments({ status: 'Pending' }),
        Booking.countDocuments({
            $or: [
                { employeeName: '' },
                { employeeName: { $exists: false } },
                { employeeName: null }
            ]
        }),
    ]);

    return {
        notifications: {
            bookings: unviewedBookings,
            contacts: unreadContacts,
            total: unviewedBookings + unreadContacts,
        },
        pendingRegistrations,
        unpickedLeads,
    };
}

/**
 * Publishes an event to the staff real-time channel via Ably REST.
 * Never throws — if Ably is unconfigured, slow, or unreachable, logs the error
 * so core business operations (booking/contact creation, status updates) always succeed.
 */
async function publishStaffEvent(eventName, payload = {}) {
    const ably = getAblyRest();
    if (!ably) {
        return false;
    }

    try {
        const channel = ably.channels.get(STAFF_NOTIFICATIONS_CHANNEL);
        const publishPromise = channel.publish(eventName, {
            ...payload,
            emittedAt: new Date().toISOString(),
        });

        await Promise.race([
            publishPromise,
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`Ably publish timed out after ${PUBLISH_TIMEOUT_MS}ms`)), PUBLISH_TIMEOUT_MS)
            ),
        ]);

        return true;
    } catch (err) {
        console.error(`[Realtime] Failed to publish "${eventName}":`, err.message || err);
        return false;
    }
}

/**
 * Convenience helper: computes fresh authoritative counts from MongoDB and publishes them.
 * Never throws.
 */
async function publishStaffCountsEvent(eventName, extraPayload = {}) {
    if (!isRealtimeConfigured()) {
        return false;
    }

    try {
        const counts = await getStaffNotificationCounts();
        return await publishStaffEvent(eventName, {
            ...extraPayload,
            counts,
        });
    } catch (err) {
        console.error(`[Realtime] Failed to compute/publish counts for "${eventName}":`, err.message || err);
        return false;
    }
}

/**
 * Creates a short-lived, least-privilege Ably TokenRequest for an authenticated staff user.
 * Grants subscribe + presence ONLY on the staff notifications channel (clients cannot publish).
 */
async function createStaffTokenRequest(staffUser) {
    const ably = getAblyRest();
    if (!ably) {
        return null;
    }

    const clientId = String(staffUser._id);
    const capability = JSON.stringify({
        [STAFF_NOTIFICATIONS_CHANNEL]: ['subscribe', 'presence'],
    });

    return await ably.auth.createTokenRequest({
        clientId,
        capability,
        ttl: 60 * 60 * 1000, // 1 hour (Ably client auto-renews via authCallback)
    });
}

/**
 * Reads currently online staff clientIds from Ably Presence on the staff channel.
 * Returns a Set<string> of staff _id strings, or null if Ably is unconfigured/unreachable.
 */
async function getLivePresenceStaffIds() {
    const ably = getAblyRest();
    if (!ably) {
        return null;
    }

    try {
        const channel = ably.channels.get(STAFF_NOTIFICATIONS_CHANNEL);
        const presencePage = await Promise.race([
            channel.presence.get(),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`Ably presence.get timed out after ${PRESENCE_TIMEOUT_MS}ms`)), PRESENCE_TIMEOUT_MS)
            ),
        ]);

        const ids = new Set();
        const items = presencePage?.items || [];
        for (const member of items) {
            if (member?.clientId) {
                ids.add(String(member.clientId));
            }
        }
        return ids;
    } catch (err) {
        console.warn('[Realtime] Unable to fetch Ably presence:', err.message || err);
        return null;
    }
}

module.exports = {
    STAFF_NOTIFICATIONS_CHANNEL,
    isRealtimeConfigured,
    getStaffNotificationCounts,
    publishStaffEvent,
    publishStaffCountsEvent,
    createStaffTokenRequest,
    getLivePresenceStaffIds,
};
