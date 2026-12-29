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
    return (process.env.VAPID_PUBLIC_KEY || '').trim() || null;
}

/**
 * Lazily configures web-push VAPID details.
 * Returns true if ready to send Web Push notifications, false otherwise.
 */
function ensureWebPushConfigured() {
    const publicKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
    const privateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
    const subject = (process.env.VAPID_SUBJECT || 'mailto:admin@senutours.lk').trim();

    if (!publicKey || !privateKey) {
        if (!warnedMissingVapid) {
            warnedMissingVapid = true;
            console.warn('[WebPush] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not configured; push notifications disabled.');
        }
        return false;
    }

    if (!vapidConfigured) {
        webpush.setVapidDetails(subject, publicKey, privateKey);
        vapidConfigured = true;
    }
    return true;
}

/**
 * Upserts a staff browser Web Push subscription in MongoDB.
 */
async function savePushSubscription(subscription, staffId, userAgent = '') {
    if (!subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
        throw new Error('Invalid push subscription payload');
    }

    return PushSubscription.findOneAndUpdate(
        { endpoint: subscription.endpoint },
        {
            endpoint: subscription.endpoint,
            keys: {
                p256dh: subscription.keys.p256dh,
                auth: subscription.keys.auth,
            },
            staffId: staffId || undefined,
            userAgent: String(userAgent || '').slice(0, 300),
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    );
}

/**
 * Removes a browser push subscription (e.g., on logout or unsubscribe).
 */
async function removePushSubscription(endpoint) {
    if (!endpoint) return;
    await PushSubscription.deleteOne({ endpoint });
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
 * Safe Web Push broadcaster to all subscribed staff browsers.
 * Never throws; automatically cleans up expired (404/410) subscriptions.
 */
async function publishStaffEvent(eventName, payload) {
    try {
        if (!ensureWebPushConfigured()) return false;

        const subscriptions = await PushSubscription.find({}, 'endpoint keys').lean();
        if (!subscriptions || subscriptions.length === 0) return false;

        const eventId = crypto.randomUUID
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

        const message = JSON.stringify({
            event: eventName,
            ...payload,
            eventId,
            publishedAt: new Date().toISOString(),
        });

        const expiredEndpoints = [];

        await Promise.allSettled(
            subscriptions.map(async (sub) => {
                try {
                    await webpush.sendNotification(
                        {
                            endpoint: sub.endpoint,
                            keys: sub.keys,
                        },
                        message,
                        { TTL: 60 }
                    );
                } catch (err) {
                    const statusCode = err?.statusCode;
                    if (statusCode === 404 || statusCode === 410) {
                        expiredEndpoints.push(sub.endpoint);
                    } else {
                        console.warn(`[WebPush] Failed to deliver "${eventName}" to endpoint:`, statusCode || err?.message);
                    }
                }
            })
        );

        if (expiredEndpoints.length > 0) {
            await PushSubscription.deleteMany({ endpoint: { $in: expiredEndpoints } }).catch(() => {});
        }

        return true;
    } catch (err) {
        console.error(`[WebPush] Failed to publish "${eventName}":`, err?.message || err);
        return false;
    }
}

async function publishBookingCreated(booking) {
    try {
        if (!ensureWebPushConfigured()) return false;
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
        console.error('[WebPush] publishBookingCreated error:', err?.message || err);
        return false;
    }
}

async function publishBookingUpdated(reason, bookingId) {
    try {
        if (!ensureWebPushConfigured()) return false;
        const counts = await computeStaffCounts();
        return await publishStaffEvent('booking.updated', {
            reason,
            bookingId: bookingId ? String(bookingId) : undefined,
            counts,
        });
    } catch (err) {
        console.error('[WebPush] publishBookingUpdated error:', err?.message || err);
        return false;
    }
}

async function publishContactCreated(contact) {
    try {
        if (!ensureWebPushConfigured()) return false;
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
        console.error('[WebPush] publishContactCreated error:', err?.message || err);
        return false;
    }
}

async function publishContactUpdated(reason, contactId) {
    try {
        if (!ensureWebPushConfigured()) return false;
        const counts = await computeStaffCounts();
        return await publishStaffEvent('contact.updated', {
            reason,
            contactId: contactId ? String(contactId) : undefined,
            counts,
        });
    } catch (err) {
        console.error('[WebPush] publishContactUpdated error:', err?.message || err);
        return false;
    }
}

async function publishNotificationsCleared() {
    try {
        if (!ensureWebPushConfigured()) return false;
        const counts = await computeStaffCounts();
        return await publishStaffEvent('notifications.cleared', { counts });
    } catch (err) {
        console.error('[WebPush] publishNotificationsCleared error:', err?.message || err);
        return false;
    }
}

async function publishVehicleRegistrationUpdated(reason, registrationId) {
    try {
        if (!ensureWebPushConfigured()) return false;
        const counts = await computeStaffCounts();
        return await publishStaffEvent('vehicle-registration.updated', {
            reason,
            registrationId: registrationId ? String(registrationId) : undefined,
            counts,
        });
    } catch (err) {
        console.error('[WebPush] publishVehicleRegistrationUpdated error:', err?.message || err);
        return false;
    }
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
    savePushSubscription,
    removePushSubscription,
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
