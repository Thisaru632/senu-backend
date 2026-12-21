const Ably = require('ably');
const crypto = require('crypto');
const Booking = require('../models/Booking');
const Contact = require('../models/Contact');
const VehicleRegistration = require('../models/VehicleRegistration');

const STAFF_CHANNEL = process.env.ABLY_STAFF_CHANNEL || 'senu-staff-notifications';

let ablyRestClient = null;
let warnedMissingKey = false;

/**
 * Lazily initializes and returns the Ably REST client.
 * Returns null safely if ABLY_API_KEY is not configured.
 */
function getAblyRestClient() {
    const apiKey = process.env.ABLY_API_KEY;
    if (!apiKey || !apiKey.trim()) {
        if (!warnedMissingKey) {
            warnedMissingKey = true;
            console.warn('[Realtime] ABLY_API_KEY is not configured; real-time publishing is disabled.');
        }
        return null;
    }

    if (!ablyRestClient) {
        ablyRestClient = new Ably.Rest({ key: apiKey.trim() });
    }
    return ablyRestClient;
}

/**
 * Computes the authoritative staff counts snapshot directly from MongoDB.
 */
async function computeStaffCounts() {
    const [unviewedBookings, unreadContacts, pendingRegCount, unpickedLeadsCount] = await Promise.all([
        Booking.countDocuments({ isViewed: false }),
        Contact.countDocuments({ status: 'new' }),
        VehicleRegistration.countDocuments({ status: 'Pending' }),
        Booking.countDocuments({
            $or: [
                { employeeName: '' },
                { employeeName: { $exists: false } },
                { employeeName: null },
            ],
        }),
    ]);

    return {
        notifications: {
            bookings: unviewedBookings,
            contacts: unreadContacts,
            total: unviewedBookings + unreadContacts,
        },
        pendingRegCount,
        unpickedLeadsCount,
    };
}

/**
 * Computes full initial hydration / reconnect reconciliation snapshot from MongoDB.
 */
async function computeFullStaffSnapshot() {
    const [counts, latestBookings] = await Promise.all([
        computeStaffCounts(),
        Booking.find(
            {},
            '_id customId name telephone vehicleName pickupLocation dropoffLocation tripType createdAt'
        )
            .sort({ createdAt: -1 })
            .limit(10)
            .lean(),
    ]);

    return {
        ...counts,
        latestBookings,
    };
}

/**
 * Creates a scoped Ably TokenRequest for an authenticated staff member.
 * Grants ONLY subscribe + presence on the staff channel (never publish).
 */
async function createStaffTokenRequest(staffUser) {
    const client = getAblyRestClient();
    if (!client) {
        return null;
    }

    const clientId = String(staffUser._id || staffUser.email || staffUser.username);
    const tokenParams = {
        clientId,
        ttl: 60 * 60 * 1000, // 1 hour
        capability: JSON.stringify({
            [STAFF_CHANNEL]: ['subscribe', 'presence'],
        }),
    };

    return client.auth.createTokenRequest(tokenParams);
}

/**
 * Safe internal publisher. Never throws; logs failures and returns boolean.
 */
async function publishStaffEvent(eventName, payload) {
    try {
        const client = getAblyRestClient();
        if (!client) return false;

        const channel = client.channels.get(STAFF_CHANNEL);
        const eventId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

        await channel.publish(eventName, {
            ...payload,
            eventId,
            publishedAt: new Date().toISOString(),
        });
        return true;
    } catch (err) {
        console.error(`[Realtime] Failed to publish "${eventName}":`, err?.message || err);
        return false;
    }
}

async function publishBookingCreated(booking) {
    try {
        if (!getAblyRestClient()) return false;
        const counts = await computeStaffCounts();
        const summary = {
            _id: String(booking._id),
            customId: booking.customId,
            name: booking.name,
            telephone: booking.telephone,
            vehicleName: booking.vehicleName,
            pickupLocation: booking.pickupLocation,
            dropoffLocation: booking.dropoffLocation,
            tripType: booking.tripType,
            createdAt: booking.createdAt || new Date().toISOString(),
        };
        return await publishStaffEvent('booking.created', {
            booking: summary,
            counts,
        });
    } catch (err) {
        console.error('[Realtime] publishBookingCreated error:', err?.message || err);
        return false;
    }
}

async function publishBookingUpdated(reason, bookingId) {
    try {
        if (!getAblyRestClient()) return false;
        const counts = await computeStaffCounts();
        return await publishStaffEvent('booking.updated', {
            reason,
            bookingId: bookingId ? String(bookingId) : undefined,
            counts,
        });
    } catch (err) {
        console.error('[Realtime] publishBookingUpdated error:', err?.message || err);
        return false;
    }
}

async function publishContactCreated(contact) {
    try {
        if (!getAblyRestClient()) return false;
        const counts = await computeStaffCounts();
        const summary = {
            _id: String(contact._id),
            fullName: contact.fullName,
            reason: contact.reason,
            createdAt: contact.createdAt || new Date().toISOString(),
        };
        return await publishStaffEvent('contact.created', {
            contact: summary,
            counts,
        });
    } catch (err) {
        console.error('[Realtime] publishContactCreated error:', err?.message || err);
        return false;
    }
}

async function publishContactUpdated(reason, contactId) {
    try {
        if (!getAblyRestClient()) return false;
        const counts = await computeStaffCounts();
        return await publishStaffEvent('contact.updated', {
            reason,
            contactId: contactId ? String(contactId) : undefined,
            counts,
        });
    } catch (err) {
        console.error('[Realtime] publishContactUpdated error:', err?.message || err);
        return false;
    }
}

async function publishNotificationsCleared() {
    try {
        if (!getAblyRestClient()) return false;
        const counts = await computeStaffCounts();
        return await publishStaffEvent('notifications.cleared', { counts });
    } catch (err) {
        console.error('[Realtime] publishNotificationsCleared error:', err?.message || err);
        return false;
    }
}

async function publishVehicleRegistrationUpdated(reason, registrationId) {
    try {
        if (!getAblyRestClient()) return false;
        const counts = await computeStaffCounts();
        return await publishStaffEvent('vehicle-registration.updated', {
            reason,
            registrationId: registrationId ? String(registrationId) : undefined,
            counts,
        });
    } catch (err) {
        console.error('[Realtime] publishVehicleRegistrationUpdated error:', err?.message || err);
        return false;
    }
}

/**
 * Fetches currently online staff identifiers from Ably Presence.
 * Returns a Set of clientIds/emails/usernames if Ably is active, or null on unavailability.
 */
async function getOnlineStaffFromPresence() {
    try {
        const client = getAblyRestClient();
        if (!client) return null;

        const channel = client.channels.get(STAFF_CHANNEL);
        const presencePage = await channel.presence.get({ limit: 200 });
        const members = presencePage?.items || [];

        const onlineSet = new Set();
        for (const member of members) {
            if (member.clientId) onlineSet.add(String(member.clientId).toLowerCase());
            if (member.data?.staffId) onlineSet.add(String(member.data.staffId).toLowerCase());
            if (member.data?.email) onlineSet.add(String(member.data.email).toLowerCase());
            if (member.data?.username) onlineSet.add(String(member.data.username).toLowerCase());
        }
        return onlineSet;
    } catch (err) {
        console.warn('[Realtime] Could not read Ably presence:', err?.message || err);
        return null;
    }
}

module.exports = {
    STAFF_CHANNEL,
    getAblyRestClient,
    computeStaffCounts,
    computeFullStaffSnapshot,
    createStaffTokenRequest,
    publishBookingCreated,
    publishBookingUpdated,
    publishContactCreated,
    publishContactUpdated,
    publishNotificationsCleared,
    publishVehicleRegistrationUpdated,
    getOnlineStaffFromPresence,
};
