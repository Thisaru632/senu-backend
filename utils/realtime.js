const webpush = require('web-push');
const crypto = require('crypto');
const Booking = require('../models/Booking');
const Contact = require('../models/Contact');
const VehicleRegistration = require('../models/VehicleRegistration');
const PushSubscription = require('../models/PushSubscription');

const STAFF_CHANNEL = 'senu-staff-notifications';

let vapidConfigured = false;
let warnedMissingVapid = false;

function getVapidPublicKey() {
    const pub = process.env.VAPID_PUBLIC_KEY;
    return pub && pub.trim() ? pub.trim() : null;
}

/**
 * Lazily configures web-push VAPID details from environment variables.
 * Returns true if configured, false safely if keys are missing.
 */
function ensureVapidConfigured() {
    if (vapidConfigured) return true;

    const publicKey = process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PUBLIC_KEY.trim();
    const privateKey = process.env.VAPID_PRIVATE_KEY && process.env.VAPID_PRIVATE_KEY.trim();
    const subject = (process.env.VAPID_SUBJECT && process.env.VAPID_SUBJECT.trim()) || 'mailto:admin@senutours.lk';

    if (!publicKey || !privateKey) {
        if (!warnedMissingVapid) {
            warnedMissingVapid = true;
            console.warn('[WebPush] VAPID_PUBLIC_KEY or VAPID_PRIVATE_KEY is not configured; push notifications are disabled.');
        }
        return false;
    }

    webpush.setVapidDetails(subject, publicKey, privateKey);
    vapidConfigured = true;
    return true;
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
 * Sends a Web Push notification payload to all subscribed staff browsers in parallel.
 * Automatically removes expired/unsubscribed endpoints (404/410).
 * Never throws so business operations (booking/contact creation) are never impacted.
 */
async function publishStaffEvent(eventName, payload) {
    try {
        if (!ensureVapidConfigured()) return false;

        const subscriptions = await PushSubscription.find({}).lean();
        if (!subscriptions || subscriptions.length === 0) return false;

        const eventId = crypto.randomUUID
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

        const messageBody = JSON.stringify({
            eventName,
            eventId,
            publishedAt: new Date().toISOString(),
            ...payload,
        });

        const staleIds = [];

        await Promise.allSettled(
            subscriptions.map(async (sub) => {
                try {
                    await webpush.sendNotification(
                        {
                            endpoint: sub.endpoint,
                            keys: sub.keys,
                        },
                        messageBody,
                        {
                            TTL: 300, // 5 minutes
                            urgency: eventName === 'booking.created' ? 'high' : 'normal',
                        }
                    );
                } catch (err) {
                    const statusCode = err && err.statusCode;
                    if (statusCode === 404 || statusCode === 410) {
                        staleIds.push(sub._id);
                    } else {
                        console.warn(`[WebPush] Failed to push "${eventName}" to ${sub.staffEmail || sub.staffId}:`, err?.message || err);
                    }
                }
            })
        );

        if (staleIds.length > 0) {
            await PushSubscription.deleteMany({ _id: { $in: staleIds } }).catch(() => {});
        }

        return true;
    } catch (err) {
        console.error(`[WebPush] Failed to publish "${eventName}":`, err?.message || err);
        return false;
    }
}

async function publishBookingCreated(booking) {
    try {
        if (!ensureVapidConfigured()) return false;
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
            notification: {
                title: 'New Booking Lead!',
                body: `${booking.name || 'A customer'} has just requested a booking.`,
                url: '/staff/leads',
                tag: `booking-${summary._id}`,
            },
        });
    } catch (err) {
        console.error('[WebPush] publishBookingCreated error:', err?.message || err);
        return false;
    }
}

// Silent update events do not send Web Push so Chrome's userVisibleOnly policy never
// shows "This site has been updated in the background" when staff tabs are closed.
// Open tabs update counts locally + across tabs via BroadcastChannel and hydrate on load.
async function publishBookingUpdated() {
    return true;
}

async function publishContactCreated(contact) {
    try {
        if (!ensureVapidConfigured()) return false;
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
            notification: {
                title: 'New Contact Inquiry',
                body: `${contact.fullName || 'Someone'} sent a message.`,
                url: '/staff/contacts',
                tag: `contact-${summary._id}`,
            },
        });
    } catch (err) {
        console.error('[WebPush] publishContactCreated error:', err?.message || err);
        return false;
    }
}

async function publishContactUpdated() {
    return true;
}

async function publishNotificationsCleared() {
    return true;
}

async function publishVehicleRegistrationUpdated() {
    return true;
}

// Legacy compatibility stubs (Ably removed in favor of Browser Web Push)
async function createStaffTokenRequest() {
    return null;
}

async function getOnlineStaffFromPresence() {
    return null;
}

module.exports = {
    STAFF_CHANNEL,
    getVapidPublicKey,
    ensureVapidConfigured,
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
