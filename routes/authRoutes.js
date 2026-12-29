const express = require('express');
const jwt = require('jsonwebtoken');
const Staff = require('../models/Staff');
const Attendance = require('../models/Attendance');
const AttendanceChangeLog = require('../models/AttendanceChangeLog');
const LeaveRequest = require('../models/LeaveRequest');
const Customer = require('../models/Customer');
const Booking = require('../models/Booking');
const Contact = require('../models/Contact');
const VehicleRegistration = require('../models/VehicleRegistration');
const PushSubscription = require('../models/PushSubscription');
const crypto = require('crypto');
const router = express.Router();
const { protect, superAdminOnly } = require('../middleware/authMiddleware');
const {
    STAFF_CHANNEL,
    getVapidPublicKey,
    computeFullStaffSnapshot,
    createStaffTokenRequest,
    publishNotificationsCleared,
    getOnlineStaffFromPresence,
} = require('../utils/realtime');

// Helper functions for date and time in configured timezone (default Asia/Colombo - UTC+5:30)
const TIMEZONE = process.env.TIMEZONE || 'Asia/Colombo';

const getLocalDateStr = (date = new Date()) => {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);
};

const getLocalTimeStr = (date = new Date()) => {
    return new Intl.DateTimeFormat('en-US', {
        timeZone: TIMEZONE,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
    }).format(date);
};

const compareENo = (a, b) => {
    const cleanA = (a || '').trim();
    const cleanB = (b || '').trim();
    const isInvalidA = !cleanA || cleanA.toLowerCase() === 'n/a' || cleanA === '-';
    const isInvalidB = !cleanB || cleanB.toLowerCase() === 'n/a' || cleanB === '-';
    if (isInvalidA && isInvalidB) return 0;
    if (isInvalidA) return 1;
    if (isInvalidB) return -1;
    return cleanA.localeCompare(cleanB, undefined, { numeric: true, sensitivity: 'base' });
};

// Generate JWT
const generateToken = (id, role) => {
    let expiry = '1h'; // Default for staff
    if (role === 'admin' || role === 'superadmin') {
        expiry = '4h';
    }
    return jwt.sign({ id }, process.env.JWT_SECRET || 'fallback_secret', {
        expiresIn: expiry
    });
};

// @desc    Issue scoped Ably TokenRequest for authenticated staff (subscribe + presence only)
// @route   GET /api/auth/ably-token (and POST alias)
// @access  Private (Authenticated active staff)
const handleAblyToken = async (req, res) => {
    try {
        const tokenRequest = await createStaffTokenRequest(req.user);
        if (!tokenRequest) {
            return res.status(503).json({
                message: 'Real-time service is not configured on this server',
                code: 'ABLY_NOT_CONFIGURED',
            });
        }
        res.set('Cache-Control', 'no-store');
        res.set('X-Ably-Channel', STAFF_CHANNEL);
        return res.json(tokenRequest);
    } catch (error) {
        console.error('[Realtime] Ably token error:', error.message);
        return res.status(500).json({ message: 'Failed to generate real-time auth token' });
    }
};

router.get('/ably-token', protect, handleAblyToken);
router.post('/ably-token', protect, handleAblyToken);

// @desc    Return VAPID public key for Browser Web Push subscription
// @route   GET /api/auth/push-public-key
// @access  Private (Authenticated active staff)
router.get('/push-public-key', protect, (req, res) => {
    const publicKey = getVapidPublicKey();
    if (!publicKey) {
        return res.status(503).json({
            message: 'Web Push is not configured on this server',
            code: 'VAPID_NOT_CONFIGURED',
        });
    }
    res.set('Cache-Control', 'no-store');
    return res.json({ publicKey });
});

// @desc    Save or update an authenticated staff member's Browser Web Push subscription
// @route   POST /api/auth/push-subscribe
// @access  Private (Authenticated active staff)
router.post('/push-subscribe', protect, async (req, res) => {
    try {
        const { subscription } = req.body || {};
        if (!subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
            return res.status(400).json({ message: 'Invalid push subscription payload' });
        }

        await PushSubscription.findOneAndUpdate(
            { endpoint: subscription.endpoint },
            {
                staffId: req.user._id,
                staffEmail: req.user.email || req.user.username || '',
                endpoint: subscription.endpoint,
                keys: {
                    p256dh: subscription.keys.p256dh,
                    auth: subscription.keys.auth,
                },
                userAgent: req.headers['user-agent'] || '',
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        return res.json({ subscribed: true });
    } catch (error) {
        console.error('[WebPush] Subscribe error:', error.message);
        return res.status(500).json({ message: 'Failed to save push subscription' });
    }
});

// @desc    Remove a staff member's Browser Web Push subscription (e.g., on logout)
// @route   POST /api/auth/push-unsubscribe
// @access  Private (Authenticated active staff)
router.post('/push-unsubscribe', protect, async (req, res) => {
    try {
        const { endpoint } = req.body || {};
        if (endpoint) {
            await PushSubscription.deleteOne({ endpoint, staffId: req.user._id });
        }
        return res.json({ unsubscribed: true });
    } catch (error) {
        console.error('[WebPush] Unsubscribe error:', error.message);
        return res.status(500).json({ message: 'Failed to remove push subscription' });
    }
});

// @desc    Initial hydration & reconnect reconciliation snapshot from MongoDB (replaces recurring polling)
// @route   GET /api/auth/staff-snapshot
// @access  Private (Authenticated active staff)
router.get('/staff-snapshot', protect, async (req, res) => {
    try {
        const snapshot = await computeFullStaffSnapshot();
        res.set('Cache-Control', 'no-store');
        return res.json(snapshot);
    } catch (error) {
        console.error('[Realtime] Staff snapshot error:', error.message);
        return res.status(500).json({ message: error.message });
    }
});

// Short-lived warm-instance cache for shared staff polling counts (15s TTL)
const STAFF_POLL_CACHE_TTL_MS = 15 * 1000;
let staffPollCache = { ts: 0, data: null };

// @desc    Unified staff portal poll (heartbeat + notification counts + sidebar counts + latest bookings)
// @route   POST /api/auth/staff-poll
router.post('/staff-poll', async (req, res) => {
    try {
        const { email, username, includeCounts = true } = req.body || {};

        // 1. Lightweight heartbeat update (no document hydration)
        const heartbeatPromise = (email || username)
            ? Staff.updateOne(
                email ? { email: String(email).toLowerCase() } : { username },
                { $set: { isOnline: true, lastActive: new Date() } }
            ).catch(() => null)
            : Promise.resolve(null);

        if (!includeCounts) {
            await heartbeatPromise;
            return res.json({ status: 'alive' });
        }

        // 2. Shared counts + latest bookings (served from 15s warm cache when fresh)
        let snapshot = null;
        if (staffPollCache.data && Date.now() - staffPollCache.ts < STAFF_POLL_CACHE_TTL_MS) {
            snapshot = staffPollCache.data;
            await heartbeatPromise;
        } else {
            const [
                ,
                unviewedBookings,
                unreadContacts,
                pendingRegCount,
                unpickedLeadsCount,
                latestBookings,
            ] = await Promise.all([
                heartbeatPromise,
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
                Booking.find(
                    {},
                    '_id customId name telephone vehicleName pickupLocation dropoffLocation tripType createdAt'
                )
                    .sort({ createdAt: -1 })
                    .limit(10)
                    .lean(),
            ]);

            snapshot = {
                notifications: {
                    bookings: unviewedBookings,
                    contacts: unreadContacts,
                    total: unviewedBookings + unreadContacts,
                },
                pendingRegCount,
                unpickedLeadsCount,
                latestBookings,
            };
            staffPollCache = { ts: Date.now(), data: snapshot };
        }

        res.json({ status: 'alive', ...snapshot });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Get notification counts (unread leads)
// @route   GET /api/auth/notifications/count
router.get('/notifications/count', async (req, res) => {
    try {
        const [unviewedBookings, unreadContacts] = await Promise.all([
            Booking.countDocuments({ isViewed: false }),
            Contact.countDocuments({ status: 'new' }),
        ]);
        res.json({
            bookings: unviewedBookings,
            contacts: unreadContacts,
            total: unviewedBookings + unreadContacts
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Get notifications list
// @route   GET /api/auth/notifications
router.get('/notifications', async (req, res) => {
    try {
        const [unviewedBookings, unreadContacts] = await Promise.all([
            Booking.find({ isViewed: false }, '_id name vehicleName createdAt').sort({ createdAt: -1 }).limit(5).lean(),
            Contact.find({ status: 'new' }, '_id fullName reason createdAt').sort({ createdAt: -1 }).limit(5).lean(),
        ]);

        const notifications = [
            ...unviewedBookings.map(b => ({
                id: b._id,
                type: 'booking',
                title: 'New Booking',
                subtitle: `${b.name} - ${b.vehicleName}`,
                createdAt: b.createdAt
            })),
            ...unreadContacts.map(c => ({
                id: c._id,
                type: 'contact',
                title: 'New Inquiry',
                subtitle: `${c.fullName} - ${c.reason}`,
                createdAt: c.createdAt
            }))
        ].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 10);

        res.json(notifications);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Mark all notifications as read
// @route   POST /api/auth/notifications/mark-all-read
router.post('/notifications/mark-all-read', async (req, res) => {
    try {
        await Promise.all([
            Booking.updateMany({ isViewed: false }, { isViewed: true }),
            Contact.updateMany({ status: 'new' }, { status: 'read' }),
        ]);
        staffPollCache = { ts: 0, data: null };
        await publishNotificationsCleared();
        res.json({ message: 'All notifications marked as read' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Register a new staff member
// @route   POST /api/auth/signup
// @access  Public (In a real app, this might be restricted to admins)
router.post('/signup', async (req, res) => {
    try {
        const { username, fullName, email, password } = req.body;

        const staffExists = await Staff.findOne({ $or: [{ email }, { username }] });
        if (staffExists) {
            return res.status(400).json({ message: 'User already exists' });
        }

        const staff = await Staff.create({
            username,
            fullName,
            email,
            password
        });

        if (staff) {
            res.status(201).json({
                message: 'Signup successful. Your account is pending approval by the Super Admin.',
                _id: staff._id,
                username: staff.username,
                fullName: staff.fullName,
                email: staff.email,
                status: staff.status
            });
        } else {
            res.status(400).json({ message: 'Invalid staff data' });
        }
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Authenticate staff & get token
// @route   POST /api/auth/login
// @access  Public
router.post('/login', async (req, res) => {
    try {
        const { email, password } = req.body;

        const staff = await Staff.findOne({ email }).select('+password');

        if (staff && (await staff.comparePassword(password))) {
            // Check if user is approved
            if (staff.status !== 'active') {
                return res.status(403).json({
                    message: staff.status === 'pending'
                        ? 'Your account is pending approval by the Super Admin.'
                        : 'Your account has been rejected. Please contact the administrator.'
                });
            }

            // Mark as online
            await Staff.findByIdAndUpdate(staff._id, {
                isOnline: true,
                lastActive: new Date()
            });

            res.json({
                _id: staff._id,
                username: staff.username,
                fullName: staff.fullName,
                email: staff.email,
                eNo: staff.eNo,
                role: staff.role,
                permissions: staff.permissions,
                token: generateToken(staff._id, staff.role)
            });
        } else {
            res.status(401).json({ message: 'Invalid email or password' });
        }
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Clock in staff member by E NO and password
// @route   POST /api/auth/clock-in
// @access  Public
router.post('/clock-in', async (req, res) => {
    try {
        const { eNo, password, location } = req.body;

        if (!eNo || !password) {
            return res.status(400).json({ message: 'Please enter both E NO and Password' });
        }

        if (!location || typeof location !== 'string' || location.includes('Permission Denied') || location.includes('Position Unavailable') || location.includes('Location Error') || location.includes('Location Not Supported') || location.includes('Timed Out')) {
            return res.status(400).json({ message: 'Location access is required. Please turn on location services on your device to clock in.' });
        }

        const trimmedENo = eNo.trim();
        const escapedENo = trimmedENo.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
        const cleanedENo = trimmedENo.replace(/[^a-zA-Z0-9]/g, '');

        // Find staff by eNo (exact or regex match from MongoDB Staff collection)
        let staff = await Staff.findOne({
            $or: [
                { eNo: { $regex: new RegExp(`^${escapedENo}$`, 'i') } },
                { eNo: { $regex: new RegExp(cleanedENo, 'i') } },
                { username: { $regex: new RegExp(`^${escapedENo}$`, 'i') } },
                { email: { $regex: new RegExp(`^${escapedENo}$`, 'i') } }
            ]
        }).select('+password');

        if (!staff) {
            return res.status(404).json({ message: `No staff user found with E NO: ${trimmedENo}` });
        }

        const isMatch = await staff.comparePassword(password);
        if (!isMatch) {
            return res.status(401).json({ message: 'Invalid password for this E NO' });
        }

        // Activate staff account if pending
        if (staff.status === 'pending') {
            staff.status = 'active';
        }

        const todayStr = getLocalDateStr();
        const clockInTimeStr = getLocalTimeStr();

        // Update staff online status
        staff.isOnline = true;
        staff.lastActive = new Date();
        await staff.save();

        // Check if there is an active session (status: 'Clocked In') from today or any previous date
        let existingActive = await Attendance.findOne({
            staffId: staff._id,
            status: 'Clocked In'
        }).sort({ date: -1, createdAt: -1 });

        if (existingActive) {
            return res.status(400).json({
                message: `You have an active session from ${existingActive.date} (${existingActive.clockInTime}). Please clock out of your previous session before clocking in again.`
            });
        }

        const attendanceRecord = await Attendance.create({
            staffId: staff._id,
            eNo: staff.eNo || trimmedENo,
            fullName: staff.fullName,
            email: staff.email,
            date: todayStr,
            clockInTime: clockInTimeStr,
            clockOutTime: 'Active Session',
            clockInLocation: location || '',
            status: 'Clocked In'
        });

        res.json({
            message: `Successfully Clocked In as ${staff.fullName}!`,
            record: {
                eNo: staff.eNo || trimmedENo,
                name: staff.fullName,
                email: staff.email,
                clockInTime: clockInTimeStr,
                date: todayStr,
                status: 'Clocked In'
            }
        });
    } catch (error) {
        console.error('Clock in error:', error);
        res.status(500).json({ message: error.message || 'Server error during clock in' });
    }
});

// @desc    Check clock-in status by E NO
// @route   POST /api/auth/clock-status
// @access  Public
router.post('/clock-status', async (req, res) => {
    try {
        const { eNo } = req.body;
        if (!eNo || !eNo.trim()) {
            return res.json({ isClockedIn: false });
        }

        const trimmedENo = eNo.trim();
        const escapedENo = trimmedENo.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
        const todayStr = getLocalDateStr();

        // Find staff by eNo
        let staff = await Staff.findOne({
            $or: [
                { eNo: { $regex: new RegExp(`^${escapedENo}$`, 'i') } },
                { username: { $regex: new RegExp(`^${escapedENo}$`, 'i') } }
            ]
        });

        if (!staff) {
            return res.json({ isClockedIn: false });
        }

        const activeRecord = await Attendance.findOne({
            staffId: staff._id,
            status: 'Clocked In'
        }).sort({ date: -1, createdAt: -1 });

        res.json({
            isClockedIn: !!activeRecord,
            record: activeRecord || null
        });
    } catch (error) {
        res.status(500).json({ isClockedIn: false });
    }
});

// @desc    Clock out staff member by E NO and password
// @route   POST /api/auth/clock-out
// @access  Public
router.post('/clock-out', async (req, res) => {
    try {
        const { eNo, password, location } = req.body;

        if (!eNo || !password) {
            return res.status(400).json({ message: 'Please enter both E NO and Password' });
        }

        if (!location || typeof location !== 'string' || location.includes('Permission Denied') || location.includes('Position Unavailable') || location.includes('Location Error') || location.includes('Location Not Supported') || location.includes('Timed Out')) {
            return res.status(400).json({ message: 'Location access is required. Please turn on location services on your device to clock out.' });
        }

        const trimmedENo = eNo.trim();
        const escapedENo = trimmedENo.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
        const cleanedENo = trimmedENo.replace(/[^a-zA-Z0-9]/g, '');

        // Find staff by eNo from MongoDB Staff collection
        let staff = await Staff.findOne({
            $or: [
                { eNo: { $regex: new RegExp(`^${escapedENo}$`, 'i') } },
                { eNo: { $regex: new RegExp(cleanedENo, 'i') } },
                { username: { $regex: new RegExp(`^${escapedENo}$`, 'i') } },
                { email: { $regex: new RegExp(`^${escapedENo}$`, 'i') } }
            ]
        }).select('+password');

        if (!staff) {
            return res.status(404).json({ message: `No staff user found with E NO: ${trimmedENo}` });
        }

        const isMatch = await staff.comparePassword(password);
        if (!isMatch) {
            return res.status(401).json({ message: 'Invalid password for this E NO' });
        }

        const todayStr = getLocalDateStr();
        const clockOutTimeStr = getLocalTimeStr();

        // Update staff online status
        staff.isOnline = false;
        await staff.save();

        let attendanceRecord = await Attendance.findOne({
            staffId: staff._id,
            status: 'Clocked In'
        }).sort({ date: -1, createdAt: -1 });

        if (!attendanceRecord) {
            attendanceRecord = await Attendance.findOne({
                staffId: staff._id,
                date: todayStr
            }).sort({ createdAt: -1 });
        }

        if (attendanceRecord) {
            attendanceRecord.status = 'Clocked Out';
            attendanceRecord.clockOutTime = clockOutTimeStr;
            attendanceRecord.clockOutDate = todayStr;
            if (location) attendanceRecord.clockOutLocation = location;
            await attendanceRecord.save();
        } else {
            attendanceRecord = await Attendance.create({
                staffId: staff._id,
                eNo: staff.eNo || trimmedENo,
                fullName: staff.fullName,
                email: staff.email,
                date: todayStr,
                clockOutDate: todayStr,
                clockInTime: '08:30 AM',
                clockOutTime: clockOutTimeStr,
                clockOutLocation: location || '',
                status: 'Clocked Out'
            });
        }

        res.json({
            message: `Successfully Clocked Out as ${staff.fullName}!`,
            record: {
                eNo: staff.eNo || trimmedENo,
                name: staff.fullName,
                email: staff.email,
                clockOutTime: clockOutTimeStr,
                date: todayStr,
                status: 'Clocked Out'
            }
        });
    } catch (error) {
        console.error('Clock out error:', error);
        res.status(500).json({ message: error.message || 'Server error during clock out' });
    }
});

// @desc    Get daily staff attendance logs (including all registered staff members)
// @route   GET /api/auth/attendance
// @access  Public
router.get('/attendance', async (req, res) => {
    try {
        let query = {};
        let targetDate = null;
        if (req.query.startDate && req.query.endDate) {
            query.date = { $gte: req.query.startDate, $lte: req.query.endDate };
        } else if (req.query.date) {
            targetDate = req.query.date;
            query.date = targetDate;
        } else if (req.query.month) {
            query.date = { $regex: new RegExp(`^${req.query.month}`) };
        } else if (req.query.all !== 'true') {
            targetDate = getLocalDateStr();
            query.date = targetDate;
        }

        const [logs, staffMembers] = await Promise.all([
            Attendance.find(query).sort({ date: -1, updatedAt: -1 }).lean(),
            Staff.find({ status: { $ne: 'rejected' } }).select('eNo fullName username email avatar role').lean(),
        ]);

        const staffNameMap = new Map();
        staffMembers.forEach(s => {
            const key = (s.eNo || '').toLowerCase().trim();
            if (key) staffNameMap.set(key, s.fullName || s.username);
        });

        const attendanceSheet = logs.map(log => {
            const cleanENo = (log.eNo || '').toLowerCase().trim();
            const dbName = cleanENo ? staffNameMap.get(cleanENo) : null;
            const finalName = (log.fullName && !log.fullName.includes('@')) ? log.fullName : (dbName || log.fullName);
            return {
                id: log._id.toString(),
                staffId: log.staffId ? log.staffId.toString() : '',
                eNo: log.eNo,
                name: finalName,
                email: log.email,
                date: log.date,
                clockInDate: log.date,
                clockOutDate: log.clockOutDate || (log.status === 'Clocked Out' ? log.date : '-'),
                clockInTime: log.clockInTime,
                clockOutTime: log.clockOutTime || 'Active Session',
                clockInLocation: log.clockInLocation || '',
                clockOutLocation: log.clockOutLocation || '',
                status: log.status || 'Clocked In',
                approvedBySuperAdmin: !!log.approvedBySuperAdmin
            };
        });

        // Include placeholder records for staff members who don't have attendance logs for targetDate
        const effectiveDate = targetDate || getLocalDateStr();
        const logsKeySet = new Set(logs.map(l => (l.eNo || l.email || '').toLowerCase().trim()));

        staffMembers.forEach(staff => {
            const key = (staff.eNo || staff.email || staff.username || '').toLowerCase().trim();
            if (key && !logsKeySet.has(key)) {
                attendanceSheet.push({
                    id: `staff_${staff._id}_${effectiveDate}`,
                    staffId: staff._id.toString(),
                    eNo: staff.eNo || 'N/A',
                    name: staff.fullName || staff.username,
                    email: staff.email,
                    date: effectiveDate,
                    clockInDate: '-',
                    clockOutDate: '-',
                    clockInTime: '-',
                    clockOutTime: '-',
                    clockInLocation: '',
                    clockOutLocation: '',
                    status: 'Not Clocked In'
                });
            }
        });

        attendanceSheet.sort((a, b) => compareENo(a.eNo, b.eNo));

        res.json(attendanceSheet);
    } catch (error) {
        console.error('Fetch attendance error:', error);
        res.status(500).json({ message: error.message || 'Failed to fetch attendance sheet' });
    }
});

// @desc    Get user-wise monthly attendance summary (all staff members, 1 row per user)
// @route   GET /api/auth/monthly-attendance?month=YYYY-MM
// @access  Public
router.get('/monthly-attendance', async (req, res) => {
    try {
        const monthQuery = req.query.month || getLocalDateStr().slice(0, 7); // Default e.g. "2026-08"
        const [yearStr, monthStr] = monthQuery.split('-');
        const year = parseInt(yearStr, 10);
        const month = parseInt(monthStr, 10);

        // Days in month
        const totalDaysInMonth = new Date(year, month, 0).getDate();
        const totalWorkingDays = Math.min(22, totalDaysInMonth);

        // Format Month Label e.g. "August 2026"
        const monthDate = new Date(year, month - 1, 1);
        const monthLabel = monthDate.toLocaleString('en-US', { month: 'long', year: 'numeric' });

        // Fetch all registered staff members and monthly attendance logs in parallel (.lean() avoids hydration CPU)
        const monthRegex = new RegExp(`^${monthQuery}`);
        const [staffMembers, monthlyLogs] = await Promise.all([
            Staff.find({ status: { $ne: 'rejected' } }).select('eNo fullName username email avatar role').lean(),
            Attendance.find({ date: { $regex: monthRegex } }).sort({ date: 1, updatedAt: -1 }).lean(),
        ]);

        // Helper to parse duration in minutes
        const calculateDurationMinutes = (clockInStr, clockOutStr) => {
            if (!clockInStr || !clockOutStr || clockOutStr === 'Active Session' || clockOutStr === '-') {
                return 0;
            }
            try {
                const parseTime = (timeStr) => {
                    const match = timeStr.match(/(\d+):(\d+)(?::(\d+))?\s*(AM|PM)?/i);
                    if (!match) return null;
                    let hours = parseInt(match[1], 10);
                    const minutes = parseInt(match[2], 10);
                    const seconds = match[3] ? parseInt(match[3], 10) : 0;
                    const ampm = match[4] ? match[4].toUpperCase() : null;

                    if (ampm === 'PM' && hours < 12) hours += 12;
                    if (ampm === 'AM' && hours === 12) hours = 0;

                    const date = new Date();
                    date.setHours(hours, minutes, seconds, 0);
                    return date;
                };

                const inTime = parseTime(clockInStr);
                const outTime = parseTime(clockOutStr);
                if (!inTime || !outTime) return 0;

                let diffMs = outTime.getTime() - inTime.getTime();
                if (diffMs < 0) diffMs += 24 * 60 * 60 * 1000;
                return Math.floor(diffMs / (1000 * 60));
            } catch (e) {
                return 0;
            }
        };

        const formatMinutesToString = (totalMins) => {
            if (!totalMins || totalMins <= 0) return '0 hrs';
            const hrs = Math.floor(totalMins / 60);
            const mins = Math.round(totalMins % 60);

            if (hrs === 0 && mins === 0) return '0 hrs';
            if (hrs === 0) return `${mins}m`;
            if (mins === 0) return `${hrs}h`;
            return `${hrs}h ${mins}m`;
        };

        // Group logs by user
        const logsByUser = new Map();
        monthlyLogs.forEach(log => {
            const key = (log.eNo || log.email || '').toLowerCase().trim();
            if (!key) return;
            if (!logsByUser.has(key)) {
                logsByUser.set(key, []);
            }
            logsByUser.get(key).push(log);
        });

        const monthlySummary = [];
        const processedKeys = new Set();

        const processUserSummary = (staffObj) => {
            const key = (staffObj.eNo || staffObj.email || staffObj.username || '').toLowerCase().trim();
            if (!key || processedKeys.has(key)) return;
            processedKeys.add(key);

            const userLogs = logsByUser.get(key) || [];
            
            // Dates where user was present (filtering out unclocked records and duplicate clock-ins on same day via Set)
            const validClockInLogs = userLogs.filter(l => l.status !== 'Not Clocked In' && l.clockInTime && l.clockInTime !== '-');
            const presentDates = new Set(validClockInLogs.map(l => l.date));
            const daysPresent = presentDates.size;
            const daysAbsent = Math.max(0, totalWorkingDays - daysPresent);

            let totalMinsNum = 0;
            let otMinsNum = 0;
            let lessMinsNum = 0;
            let shortLeavesCount = 0;

            const dailyMinutesMap = new Map();
            userLogs.forEach(l => {
                const mins = calculateDurationMinutes(l.clockInTime, l.clockOutTime);
                const prev = dailyMinutesMap.get(l.date) || { mins: 0, isApproved: false };
                prev.mins += mins;
                if (l.approvedBySuperAdmin) prev.isApproved = true;
                dailyMinutesMap.set(l.date, prev);
            });

            dailyMinutesMap.forEach((dayObj) => {
                const dayMins = dayObj.mins;
                // If daily worked hours exceed 19 hours (1140 minutes) and NOT approved by super admin, do NOT count as valid hours!
                if (dayMins > 1140 && !dayObj.isApproved) {
                    return; // Excluded until approved by Super Admin
                }

                totalMinsNum += dayMins;
                if (dayMins > 540) { // > 9 hours
                    otMinsNum += (dayMins - 540);
                } else if (dayMins > 0 && dayMins < 540) { // < 9 hours
                    lessMinsNum += (540 - dayMins);
                }
                if (dayMins > 0 && dayMins < 240) { // < 4 hours
                    shortLeavesCount += 1;
                }
            });

            const formattedTotalHours = formatMinutesToString(totalMinsNum);
            const formattedOtHours = formatMinutesToString(otMinsNum);
            const formattedLessHours = formatMinutesToString(lessMinsNum);

            const netMinsNum = otMinsNum - lessMinsNum;
            let formattedActualOtOrLoss = '0 hrs';
            if (netMinsNum > 0) {
                formattedActualOtOrLoss = `+${formatMinutesToString(netMinsNum)}`;
            } else if (netMinsNum < 0) {
                formattedActualOtOrLoss = `-${formatMinutesToString(Math.abs(netMinsNum))}`;
            } else {
                formattedActualOtOrLoss = '0 hrs';
            }

            monthlySummary.push({
                id: staffObj._id ? staffObj._id.toString() : (staffObj.id || key),
                eNo: staffObj.eNo || 'N/A',
                name: staffObj.fullName || staffObj.name || staffObj.username || 'Staff User',
                email: staffObj.email || '',
                avatar: staffObj.avatar || '',
                month: monthLabel,
                totalDays: totalWorkingDays,
                daysPresent,
                daysAbsent,
                shortLeaves: shortLeavesCount,
                leaves: daysAbsent,
                totalHours: formattedTotalHours,
                otHours: formattedOtHours,
                lessHours: formattedLessHours,
                actualOtOrLossHours: formattedActualOtOrLoss,
            });
        };

        // 1. Process staff members
        staffMembers.forEach(staff => processUserSummary(staff));

        // 2. Process any additional users found in logs
        monthlyLogs.forEach(log => processUserSummary({
            id: log._id.toString(),
            eNo: log.eNo,
            name: log.fullName,
            email: log.email,
            avatar: ''
        }));

        monthlySummary.sort((a, b) => compareENo(a.eNo, b.eNo));

        res.json(monthlySummary);
    } catch (error) {
        console.error('Fetch monthly attendance error:', error);
        res.status(500).json({ message: error.message || 'Failed to fetch monthly attendance' });
    }
});


// Helper: Resolve who made an attendance change from JWT Bearer token
const resolveCallerInfo = async (req) => {
    const fallback = {
        staffId: null,
        name: req.body?.changedByName || 'Unknown User',
        eNo: req.body?.changedByENo || '',
        email: req.body?.changedByEmail || '',
        role: req.body?.changedByRole || '',
    };
    try {
        if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
            const token = req.headers.authorization.split(' ')[1];
            if (token && token !== 'null' && token !== 'undefined') {
                const decoded = jwt.decode(token);
                if (decoded && decoded.id) {
                    const caller = await Staff.findById(decoded.id).select('fullName eNo email role').lean();
                    if (caller) {
                        return {
                            staffId: caller._id,
                            name: caller.fullName || fallback.name,
                            eNo: caller.eNo || '',
                            email: caller.email || '',
                            role: caller.role || '',
                        };
                    }
                }
            }
        }
    } catch (err) {
        console.warn('Resolve caller info error:', err);
    }
    return fallback;
};

// Helper: Safely persist an attendance change log without disrupting main operations
const logAttendanceChange = async ({ action, changedBy, targetUser, attendanceId, attendanceDate, changes = [], summary = '' }) => {
    try {
        await AttendanceChangeLog.create({
            action,
            changedBy,
            targetUser,
            attendanceId: attendanceId ? String(attendanceId) : '',
            attendanceDate: attendanceDate || getLocalDateStr(),
            changes,
            summary,
        });
    } catch (logErr) {
        console.error('Failed to write attendance change log:', logErr);
    }
};

// @desc    Get attendance change logs (newest first)
// @route   GET /api/auth/attendance-change-logs
// @access  Admin / SuperAdmin
router.get('/attendance-change-logs', async (req, res) => {
    try {
        const { startDate, endDate, action, search, limit } = req.query;
        const query = {};

        if (action && action !== 'all') {
            query.action = action;
        }

        if (startDate || endDate) {
            query.attendanceDate = {};
            if (startDate) query.attendanceDate.$gte = String(startDate);
            if (endDate) query.attendanceDate.$lte = String(endDate);
        }

        if (search && String(search).trim()) {
            const regex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            query.$or = [
                { 'changedBy.name': regex },
                { 'changedBy.eNo': regex },
                { 'targetUser.name': regex },
                { 'targetUser.eNo': regex },
                { attendanceDate: regex },
                { summary: regex },
            ];
        }

        const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000);
        const logs = await AttendanceChangeLog.find(query)
            .sort({ createdAt: -1 })
            .limit(parsedLimit)
            .lean();

        res.json(logs);
    } catch (error) {
        console.error('Fetch attendance change logs error:', error);
        res.status(500).json({ message: 'Failed to fetch attendance change logs' });
    }
});

// @desc    Update attendance log by ID (or create if synthetic ID for staff member)
// @route   PUT /api/auth/attendance/:id
// @access  SuperAdmin and Admin
router.put('/attendance/:id', async (req, res) => {
    try {
        const callerInfo = await resolveCallerInfo(req);
        if (callerInfo.staffId) {
            const callerRole = (callerInfo.role || '').toLowerCase();
            if (callerRole !== 'superadmin' && callerRole !== 'admin') {
                return res.status(403).json({ message: 'Only Admin and SuperAdmin can edit attendance records' });
            }
        }

        const { date, clockInDate, clockInTime, clockOutDate, clockOutTime, status, eNo, name, fullName, email } = req.body;
        let attendance = null;

        if (!req.params.id.startsWith('staff_')) {
            attendance = await Attendance.findById(req.params.id);
        }

        if (!attendance) {
            const staff = await Staff.findOne({
                $or: [
                    { eNo: eNo ? eNo.trim() : '' },
                    { email: email ? email.trim() : '' }
                ]
            });

            attendance = await Attendance.create({
                staffId: staff ? staff._id : null,
                eNo: eNo || (staff ? staff.eNo : 'N/A'),
                fullName: fullName || name || (staff ? staff.fullName : 'Staff Member'),
                email: email || (staff ? staff.email : ''),
                date: date || clockInDate || getLocalDateStr(),
                clockInTime: clockInTime || '08:30 AM',
                clockOutDate: clockOutDate || '',
                clockOutTime: clockOutTime || '-',
                status: status || 'Clocked In'
            });

            const createdChanges = [
                { field: 'Clock In', oldValue: '-', newValue: `${attendance.date} ${attendance.clockInTime}` },
                { field: 'Clock Out', oldValue: '-', newValue: `${attendance.clockOutDate || attendance.date} ${attendance.clockOutTime}` },
                { field: 'Status', oldValue: '-', newValue: attendance.status },
            ];
            await logAttendanceChange({
                action: 'Record Created',
                changedBy: callerInfo,
                targetUser: {
                    staffId: attendance.staffId || null,
                    name: attendance.fullName,
                    eNo: attendance.eNo,
                    email: attendance.email,
                },
                attendanceId: attendance._id,
                attendanceDate: attendance.date,
                changes: createdChanges,
                summary: `Created attendance record (${attendance.clockInTime} - ${attendance.clockOutTime})`,
            });

            return res.json({ message: 'Attendance record created successfully', attendance });
        }

        // Capture previous values before mutation for Change Log
        const prev = {
            date: attendance.date || '',
            clockInTime: attendance.clockInTime || '',
            clockOutDate: attendance.clockOutDate || '',
            clockOutTime: attendance.clockOutTime || '',
            status: attendance.status || '',
            approvedBySuperAdmin: !!attendance.approvedBySuperAdmin,
        };

        if (date !== undefined) attendance.date = date;
        if (clockInDate !== undefined) attendance.date = clockInDate;
        if (clockInTime !== undefined) attendance.clockInTime = clockInTime;
        if (clockOutDate !== undefined) attendance.clockOutDate = clockOutDate;
        if (clockOutTime !== undefined) attendance.clockOutTime = clockOutTime;
        if (status !== undefined) attendance.status = status;
        if (req.body.approvedBySuperAdmin !== undefined) {
            attendance.approvedBySuperAdmin = req.body.approvedBySuperAdmin;
            attendance.approvedAt = req.body.approvedBySuperAdmin ? new Date() : null;
            attendance.approvedBy = req.body.approvedBySuperAdmin ? callerInfo.name : '';
        }

        await attendance.save();

        // Build diff of changed fields
        const timeOrStatusChanges = [];
        if (prev.date !== (attendance.date || '')) {
            timeOrStatusChanges.push({ field: 'Clock-In Date', oldValue: prev.date || '-', newValue: attendance.date || '-' });
        }
        if (prev.clockInTime !== (attendance.clockInTime || '')) {
            timeOrStatusChanges.push({ field: 'Clock-In Time', oldValue: prev.clockInTime || '-', newValue: attendance.clockInTime || '-' });
        }
        if (prev.clockOutDate !== (attendance.clockOutDate || '')) {
            timeOrStatusChanges.push({ field: 'Clock-Out Date', oldValue: prev.clockOutDate || '-', newValue: attendance.clockOutDate || '-' });
        }
        if (prev.clockOutTime !== (attendance.clockOutTime || '')) {
            timeOrStatusChanges.push({ field: 'Clock-Out Time', oldValue: prev.clockOutTime || '-', newValue: attendance.clockOutTime || '-' });
        }
        if (prev.status !== (attendance.status || '')) {
            timeOrStatusChanges.push({ field: 'Status', oldValue: prev.status || '-', newValue: attendance.status || '-' });
        }

        const approvalChanged = prev.approvedBySuperAdmin !== !!attendance.approvedBySuperAdmin;
        const targetUser = {
            staffId: attendance.staffId || null,
            name: attendance.fullName,
            eNo: attendance.eNo,
            email: attendance.email,
        };

        if (timeOrStatusChanges.length > 0) {
            const allChanges = approvalChanged
                ? [
                    ...timeOrStatusChanges,
                    {
                        field: 'Approval',
                        oldValue: prev.approvedBySuperAdmin ? 'Approved' : 'Pending',
                        newValue: attendance.approvedBySuperAdmin ? 'Approved' : 'Pending',
                    },
                ]
                : timeOrStatusChanges;

            await logAttendanceChange({
                action: 'Time Edited',
                changedBy: callerInfo,
                targetUser,
                attendanceId: attendance._id,
                attendanceDate: attendance.date,
                changes: allChanges,
                summary: allChanges.map(c => `${c.field}: ${c.oldValue} → ${c.newValue}`).join('; '),
            });
        } else if (approvalChanged) {
            const isNowApproved = !!attendance.approvedBySuperAdmin;
            await logAttendanceChange({
                action: isNowApproved ? 'Approved' : 'Approval Revoked',
                changedBy: callerInfo,
                targetUser,
                attendanceId: attendance._id,
                attendanceDate: attendance.date,
                changes: [
                    {
                        field: 'Approval',
                        oldValue: prev.approvedBySuperAdmin ? 'Approved' : 'Pending',
                        newValue: isNowApproved ? 'Approved' : 'Pending',
                    },
                ],
                summary: isNowApproved
                    ? `Approved attendance for ${attendance.date}`
                    : `Revoked approval for ${attendance.date}`,
            });
        }

        res.json({ message: 'Attendance record updated successfully', attendance });
    } catch (error) {
        console.error('Update attendance error:', error);
        res.status(500).json({ message: error.message || 'Failed to update attendance record' });
    }
});

// @desc    Approve attendance record(s) by day or IDs (Super Admin approval for >19h)
// @route   POST /api/auth/attendance/approve-day
router.post('/attendance/approve-day', async (req, res) => {
    try {
        const callerInfo = await resolveCallerInfo(req);
        const { eNo, email, date, ids, approved } = req.body;
        const isApproved = approved !== false; // default true

        let targetQuery = null;
        if (Array.isArray(ids) && ids.length > 0) {
            targetQuery = { _id: { $in: ids } };
        } else if (date) {
            targetQuery = { date };
            if (eNo && eNo !== 'N/A') targetQuery.eNo = eNo;
            else if (email) targetQuery.email = email;
        }

        if (targetQuery) {
            const matchedRecords = await Attendance.find(targetQuery).lean();
            await Attendance.updateMany(
                targetQuery,
                {
                    $set: {
                        approvedBySuperAdmin: isApproved,
                        approvedAt: isApproved ? new Date() : null,
                        approvedBy: isApproved ? callerInfo.name : '',
                    },
                }
            );

            const sample = matchedRecords[0];
            if (sample || date) {
                await logAttendanceChange({
                    action: isApproved ? 'Approved' : 'Approval Revoked',
                    changedBy: callerInfo,
                    targetUser: {
                        staffId: sample?.staffId || null,
                        name: sample?.fullName || req.body.name || req.body.fullName || eNo || email || 'Staff Member',
                        eNo: sample?.eNo || eNo || 'N/A',
                        email: sample?.email || email || '',
                    },
                    attendanceId: sample?._id ? String(sample._id) : (Array.isArray(ids) ? ids.join(',') : ''),
                    attendanceDate: sample?.date || date || getLocalDateStr(),
                    changes: [
                        {
                            field: 'Approval',
                            oldValue: isApproved ? 'Pending' : 'Approved',
                            newValue: isApproved ? 'Approved' : 'Pending',
                        },
                    ],
                    summary: isApproved
                        ? `Approved attendance for ${sample?.date || date || ''}${matchedRecords.length > 1 ? ` (${matchedRecords.length} sessions)` : ''}`
                        : `Revoked attendance approval for ${sample?.date || date || ''}`,
                });
            }
        }

        res.json({ message: isApproved ? 'Attendance approved successfully' : 'Attendance approval revoked successfully' });
    } catch (err) {
        console.error('Approve attendance error:', err);
        res.status(500).json({ message: err.message || 'Failed to approve attendance' });
    }
});

// @desc    Approve single attendance record by ID
// @route   PUT /api/auth/attendance/:id/approve
router.put('/attendance/:id/approve', async (req, res) => {
    try {
        const callerInfo = await resolveCallerInfo(req);
        const attendance = await Attendance.findById(req.params.id);
        if (!attendance) {
            return res.status(404).json({ message: 'Attendance record not found' });
        }
        const wasApproved = !!attendance.approvedBySuperAdmin;
        attendance.approvedBySuperAdmin = true;
        attendance.approvedAt = new Date();
        attendance.approvedBy = callerInfo.name;
        await attendance.save();

        await logAttendanceChange({
            action: 'Approved',
            changedBy: callerInfo,
            targetUser: {
                staffId: attendance.staffId || null,
                name: attendance.fullName,
                eNo: attendance.eNo,
                email: attendance.email,
            },
            attendanceId: attendance._id,
            attendanceDate: attendance.date,
            changes: [
                { field: 'Approval', oldValue: wasApproved ? 'Approved' : 'Pending', newValue: 'Approved' },
            ],
            summary: `Approved attendance for ${attendance.date}`,
        });

        res.json({ message: 'Attendance record approved successfully', attendance });
    } catch (err) {
        console.error('Approve record error:', err);
        res.status(500).json({ message: err.message || 'Failed to approve record' });
    }
});

// Handler for deleting attendance record
const deleteAttendanceRecord = async (req, res) => {
    try {
        const callerInfo = await resolveCallerInfo(req);
        if (callerInfo.staffId) {
            const callerRole = (callerInfo.role || '').toLowerCase();
            if (callerRole !== 'superadmin') {
                return res.status(403).json({ message: 'Only SuperAdmin can delete attendance records' });
            }
        }

        const recordId = req.params.id;
        if (!recordId || recordId.startsWith('staff_')) {
            return res.status(400).json({ message: 'No recorded attendance to delete' });
        }

        const attendance = await Attendance.findById(recordId);
        if (!attendance) {
            return res.status(404).json({ message: 'Attendance record not found' });
        }

        await Attendance.findByIdAndDelete(recordId);

        await logAttendanceChange({
            action: 'Record Deleted',
            changedBy: callerInfo,
            targetUser: {
                staffId: attendance.staffId || null,
                name: attendance.fullName,
                eNo: attendance.eNo,
                email: attendance.email,
            },
            attendanceId: attendance._id,
            attendanceDate: attendance.date,
            changes: [
                { field: 'Clock In', oldValue: `${attendance.date} ${attendance.clockInTime}`, newValue: 'Deleted' },
                { field: 'Clock Out', oldValue: `${attendance.clockOutDate || attendance.date} ${attendance.clockOutTime}`, newValue: 'Deleted' },
            ],
            summary: `Deleted attendance record for ${attendance.date} (${attendance.clockInTime} - ${attendance.clockOutTime})`,
        });

        res.json({ message: 'Attendance record deleted successfully' });
    } catch (error) {
        console.error('Delete attendance error:', error);
        res.status(500).json({ message: error.message || 'Failed to delete attendance record' });
    }
};

// @desc    Delete attendance record by ID
// @route   DELETE /api/auth/attendance/:id
// @access  Public (matches PUT /attendance/:id)
router.delete('/attendance/:id', deleteAttendanceRecord);
router.post('/attendance/:id/delete', deleteAttendanceRecord);
router.post('/attendance/delete/:id', deleteAttendanceRecord);

// ==========================================
// LEAVE REQUESTS API (MongoDB Persisted)
// ==========================================
const serializeLeaveRequest = (doc) => ({
    id: String(doc._id),
    _id: String(doc._id),
    staffId: doc.staffId ? String(doc.staffId) : undefined,
    eNo: doc.eNo || 'N/A',
    staffName: doc.staffName || 'Staff Member',
    staffEmail: doc.staffEmail || '',
    avatar: doc.avatar || '',
    leaveType: doc.leaveType || 'Casual',
    fromDate: doc.fromDate,
    toDate: doc.toDate,
    period: doc.period || 'Full Day',
    daysCount: typeof doc.daysCount === 'number' ? doc.daysCount : 1,
    reason: doc.reason || '',
    appliedDate: doc.appliedDate || getLocalDateStr(),
    status: doc.status || 'Pending',
    approvedBy: doc.approvedBy || undefined,
    approvedAt: doc.approvedAt || undefined,
    hrNotes: doc.hrNotes || undefined,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
});

// @desc    Lightweight staff directory (eNo, fullName, email, avatar) without scanning attendance history
// @route   GET /api/auth/staff-directory
router.get('/staff-directory', async (req, res) => {
    try {
        const staff = await Staff.find({}, 'eNo fullName email avatar').lean();
        res.json(staff.map((s) => ({
            id: String(s._id),
            eNo: s.eNo || '',
            name: s.fullName || 'Staff Member',
            email: s.email || '',
            avatar: s.avatar || '',
        })));
    } catch (error) {
        console.error('Fetch staff directory error:', error);
        res.status(500).json({ message: 'Failed to fetch staff directory' });
    }
});

// @desc    Get all leave requests (newest first)
// @route   GET /api/auth/leave-requests
router.get('/leave-requests', async (req, res) => {
    try {
        const leaves = await LeaveRequest.find({}).sort({ createdAt: -1 }).lean();
        res.json(leaves.map(serializeLeaveRequest));
    } catch (error) {
        console.error('Fetch leave requests error:', error);
        res.status(500).json({ message: 'Failed to fetch leave requests' });
    }
});

// @desc    Create a new leave request
// @route   POST /api/auth/leave-requests
router.post('/leave-requests', async (req, res) => {
    try {
        const callerInfo = await resolveCallerInfo(req);
        const {
            eNo,
            staffName,
            staffEmail,
            avatar,
            leaveType,
            fromDate,
            toDate,
            period,
            daysCount,
            reason,
            appliedDate,
        } = req.body;

        if (!fromDate || !toDate) {
            return res.status(400).json({ message: 'From Date and To Date are required' });
        }

        const resolvedENo = (eNo && eNo !== 'N/A' ? eNo : callerInfo.eNo) || 'N/A';
        const resolvedName = staffName || (callerInfo.name !== 'Unknown User' ? callerInfo.name : 'Staff Member');
        const resolvedEmail = staffEmail || callerInfo.email || '';

        const created = await LeaveRequest.create({
            staffId: callerInfo.staffId || null,
            eNo: resolvedENo,
            staffName: resolvedName,
            staffEmail: resolvedEmail,
            avatar: avatar || '',
            leaveType: leaveType || 'Casual',
            fromDate,
            toDate,
            period: period || 'Full Day',
            daysCount: typeof daysCount === 'number' ? daysCount : 1,
            reason: reason || '',
            appliedDate: appliedDate || getLocalDateStr(),
            status: 'Pending',
        });

        res.status(201).json(serializeLeaveRequest(created));
    } catch (error) {
        console.error('Create leave request error:', error);
        res.status(500).json({ message: error.message || 'Failed to submit leave request' });
    }
});

// @desc    Update leave request (approve/reject/hrNotes or edit)
// @route   PUT /api/auth/leave-requests/:id
router.put('/leave-requests/:id', async (req, res) => {
    try {
        const callerInfo = await resolveCallerInfo(req);
        const leave = await LeaveRequest.findById(req.params.id);
        if (!leave) {
            return res.status(404).json({ message: 'Leave request not found' });
        }

        const {
            status,
            hrNotes,
            approvedBy,
            approvedAt,
            leaveType,
            fromDate,
            toDate,
            period,
            daysCount,
            reason,
        } = req.body;

        if (status !== undefined && status !== leave.status) {
            if (callerInfo.staffId) {
                const callerRole = (callerInfo.role || '').toLowerCase();
                if (callerRole !== 'superadmin' && callerRole !== 'admin') {
                    return res.status(403).json({ message: 'Only Admin and Super Admin users can approve or reject leave requests' });
                }
            }
            leave.status = status;
            leave.approvedBy = approvedBy || (callerInfo.name !== 'Unknown User' ? `${callerInfo.name} (${callerInfo.role || 'admin'})` : 'HR Section');
            leave.approvedAt = approvedAt || getLocalDateStr();
        }

        if (hrNotes !== undefined) leave.hrNotes = hrNotes || '';
        if (leaveType !== undefined) leave.leaveType = leaveType;
        if (fromDate !== undefined) leave.fromDate = fromDate;
        if (toDate !== undefined) leave.toDate = toDate;
        if (period !== undefined) leave.period = period;
        if (daysCount !== undefined) leave.daysCount = daysCount;
        if (reason !== undefined) leave.reason = reason;

        await leave.save();
        res.json(serializeLeaveRequest(leave));
    } catch (error) {
        console.error('Update leave request error:', error);
        res.status(500).json({ message: error.message || 'Failed to update leave request' });
    }
});

// @desc    Delete a leave request
// @route   DELETE /api/auth/leave-requests/:id
router.delete('/leave-requests/:id', async (req, res) => {
    try {
        const callerInfo = await resolveCallerInfo(req);
        if (callerInfo.staffId) {
            const callerRole = (callerInfo.role || '').toLowerCase();
            if (callerRole !== 'superadmin' && callerRole !== 'admin') {
                return res.status(403).json({ message: 'Only Admin and Super Admin users can delete leave records' });
            }
        }

        const deleted = await LeaveRequest.findByIdAndDelete(req.params.id);
        if (!deleted) {
            return res.status(404).json({ message: 'Leave request not found' });
        }

        res.json({ message: 'Leave request deleted successfully' });
    } catch (error) {
        console.error('Delete leave request error:', error);
        res.status(500).json({ message: error.message || 'Failed to delete leave request' });
    }
});


// @desc    Logout a staff member (mark as offline)
// @route   POST /api/auth/logout
// @access  Public
router.post('/logout', async (req, res) => {
    try {
        const { email, username } = req.body;
        console.log(`[Auth] Logout request for: ${email || username}`);
        const query = email ? { email: email.toLowerCase() } : { username };
        const result = await Staff.findOneAndUpdate(query, {
            isOnline: false,
            lastLogout: new Date()
        });
        if (result) {
            console.log(`[Auth] Successfully logged out: ${result.username}`);
        } else {
            console.log(`[Auth] Logout failed: User not found for ${email || username}`);
        }
        res.json({ message: 'Logged out successfully' });
    } catch (error) {
        console.error(`[Auth] Logout error:`, error);
        res.status(500).json({ message: error.message });
    }
});

// @desc    Mark a staff member as online (called on app load if already authenticated)
// @route   POST /api/auth/mark-online
// @access  Public
router.post('/mark-online', async (req, res) => {
    try {
        const { email, username } = req.body;
        console.log(`[Auth] Mark-online request for: ${email || username}`);
        const query = email ? { email: email.toLowerCase() } : { username };
        const result = await Staff.findOneAndUpdate(query, {
            isOnline: true,
            lastActive: new Date()
        });
        if (result) {
            console.log(`[Auth] Successfully marked online: ${result.username}`);
        }
        res.json({ message: 'Marked as online' });
    } catch (error) {
        console.error(`[Auth] Mark-online error:`, error.message);
        res.status(500).json({ message: error.message });
    }
});

// @desc    Heartbeat to keep session alive
// @route   POST /api/auth/heartbeat
// @access  Public
router.post('/heartbeat', async (req, res) => {
    try {
        const { email, username } = req.body;
        const query = email ? { email: email.toLowerCase() } : { username };
        await Staff.updateOne(query, {
            $set: {
                isOnline: true,
                lastActive: new Date()
            }
        });
        res.json({ status: 'alive' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Forgot password (send OTP)
// @route   POST /api/auth/forgot-password
// @access  Public
router.post('/forgot-password', async (req, res) => {
    try {
        const { email } = req.body;
        const staff = await Staff.findOne({ email });

        if (!staff) {
            return res.status(404).json({ message: 'User not found' });
        }

        // Generate 6 digit OTP
        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        const expires = new Date();
        expires.setMinutes(expires.getMinutes() + 10); // Expire in 10 mins

        staff.resetPasswordOTP = otp;
        staff.resetPasswordExpires = expires;
        await staff.save();

        // Send Email (lazy-load nodemailer only when sending OTP)
        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            service: 'gmail', // or use host/port for custom SMTP
            auth: {
                user: process.env.EMAIL_USER,
                pass: process.env.EMAIL_PASS
            }
        });

        const mailOptions = {
            from: process.env.EMAIL_USER,
            to: staff.email,
            subject: 'Senu Tours - Password Reset OTP',
            html: `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
                    <h2 style="color: #0d9488;">Password Reset Request</h2>
                    <p>Hello ${staff.fullName},</p>
                    <p>We received a request to reset your password. Use the following OTP to proceed:</p>
                    <div style="background: #f0fdfa; padding: 15px; border-radius: 8px; text-align: center; margin: 20px 0;">
                        <span style="font-size: 28px; font-weight: bold; color: #0d9488; letter-spacing: 5px;">${otp}</span>
                    </div>
                    <p>This OTP is valid for 10 minutes. If you did not request this, please ignore this email.</p>
                    <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;" />
                    <p style="font-size: 12px; color: #999;">Regards, <br />Senu Tours Team</p>
                </div>
            `
        };

        if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
            await transporter.sendMail(mailOptions);
            res.json({ message: 'OTP sent to your email' });
        } else {
            console.warn('EMAIL_USER and EMAIL_PASS not set in .env. OTP is:', otp);
            res.status(500).json({ message: 'Email service not configured. Please contact the administrator.' });
        }
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Reset password (verify OTP & update pass)
// @route   POST /api/auth/reset-password
// @access  Public
router.post('/reset-password', async (req, res) => {
    try {
        const { email, otp, newPassword } = req.body;
        const staff = await Staff.findOne({
            email,
            resetPasswordOTP: otp,
            resetPasswordExpires: { $gt: Date.now() }
        });

        if (!staff) {
            return res.status(400).json({ message: 'Invalid or expired OTP' });
        }

        // Set new password
        staff.password = newPassword;
        staff.resetPasswordOTP = null;
        staff.resetPasswordExpires = null;
        await staff.save();

        res.json({ message: 'Password reset successfully. You can now log in.' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Get all staff members with their performance stats
// @route   GET /api/auth/employees
// @access  Private (In a real app, use auth middleware)
router.get('/employees', async (req, res) => {
    try {
        const { startDate, endDate } = req.query;

        const dateFilter = {};
        if (startDate && endDate) {
            dateFilter.createdAt = {
                $gte: new Date(startDate),
                $lte: new Date(new Date(endDate).setHours(23, 59, 59, 999))
            };
        }

        // Check live Ably Presence first (no 60s DB heartbeat needed); fall back to DB lastActive if Ably unavailable
        const presenceOnlineSet = await getOnlineStaffFromPresence();
        if (!presenceOnlineSet) {
            const threshold = new Date(Date.now() - 2 * 60 * 1000); // 2 minutes fallback
            await Staff.updateMany(
                { lastActive: { $lt: threshold }, isOnline: true },
                { isOnline: false }
            );
        }

        // Fetch all staff
        const staffList = await Staff.find({}, 'username fullName email role isOnline lastLogout createdAt lastActive').lean();

        const isStaffPresent = (staff) => {
            if (!presenceOnlineSet) return staff.isOnline || false;
            return (
                presenceOnlineSet.has(String(staff._id).toLowerCase()) ||
                (staff.email && presenceOnlineSet.has(String(staff.email).toLowerCase())) ||
                (staff.username && presenceOnlineSet.has(String(staff.username).toLowerCase()))
            );
        };

        // Fetch stats for bookings
        const bookingStats = await Booking.aggregate([
            { $match: dateFilter },
            {
                $group: {
                    _id: "$employeeName",
                    total: { $sum: 1 },
                    confirmed: { $sum: { $cond: [{ $eq: ["$status", "Confirmed"] }, 1, 0] } },
                    sentInquiries: { $sum: { $cond: [{ $eq: ["$status", "Sent Inquiry"] }, 1, 0] } },
                    rejected: { $sum: { $cond: [{ $in: ["$status", ["Rejected", "Cancelled"]] }, 1, 0] } },
                    ignored: { $sum: { $cond: [{ $eq: ["$status", "Ignored"] }, 1, 0] } }
                }
            }
        ]);

        // Merge stats with staff list
        const performanceData = staffList.map(staff => {
            const bStat = bookingStats.find(s => s._id === staff.fullName || s._id === staff.username) || { total: 0, confirmed: 0, sentInquiries: 0, rejected: 0 };

            const total = bStat.total;
            const confirmed = bStat.confirmed;
            const sentInquiries = bStat.sentInquiries;
            const rejected = bStat.rejected;
            const ignored = bStat.ignored || 0;

            return {
                name: staff.fullName || staff.username,
                username: staff.username,
                email: staff.email,
                isOnline: isStaffPresent(staff),
                lastLogout: staff.lastLogout || null,
                total,
                confirmed,
                sentInquiries,
                rejected,
                ignored,
                rate: total > 0 ? (confirmed / total) * 100 : 0
            };
        });

        // Fetch global BOOKING-ONLY lead stats (contacts/inquiries excluded from this section)
        const totalLeads = await Booking.countDocuments(dateFilter);
        const confirmedLeads = await Booking.countDocuments({ ...dateFilter, status: "Confirmed" });
        const pendingLeads = await Booking.countDocuments({ ...dateFilter, status: "Pending" });
        // Count both 'Rejected' and 'Cancelled' so neither is missed on the dashboard
        const rejectedLeads = await Booking.countDocuments({ ...dateFilter, status: { $in: ["Rejected", "Cancelled"] } });
        const sentInquiries = await Booking.countDocuments({ ...dateFilter, status: "Sent Inquiry" });

        res.json({
            performance: performanceData,
            stats: {
                totalLeads,
                confirmedLeads,
                pendingLeads,
                rejectedLeads,
                sentInquiries,
                ignoredLeads: await Booking.countDocuments({ ...dateFilter, status: "Ignored" }),
            },
            packageStats: {
                totalPackages: 0,
                packageBookings: 0,
                canceledBookings: 0
            }
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Get all users for management
// @route   GET /api/auth/users
// @access  Private (Super Admin Only)
router.get('/users', protect, superAdminOnly, async (req, res) => {
    try {
        // Check live Ably Presence first; fall back to DB lastActive if Ably unavailable
        const presenceOnlineSet = await getOnlineStaffFromPresence();
        if (!presenceOnlineSet) {
            const threshold = new Date(Date.now() - 2 * 60 * 1000); // 2 minutes fallback
            await Staff.updateMany(
                { lastActive: { $lt: threshold }, isOnline: true },
                { isOnline: false }
            );
        }

        const users = await Staff.find({}, 'username fullName email role isOnline createdAt permissions status lastActive eNo').lean();
        const enrichedUsers = presenceOnlineSet
            ? users.map((u) => ({
                ...u,
                isOnline:
                    presenceOnlineSet.has(String(u._id).toLowerCase()) ||
                    (u.email && presenceOnlineSet.has(String(u.email).toLowerCase())) ||
                    (u.username && presenceOnlineSet.has(String(u.username).toLowerCase())),
            }))
            : users;
        res.json(enrichedUsers);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Update user (role, permissions, or status)
// @route   PUT /api/auth/users/:id
// @access  Private (Super Admin Only)
router.get('/users/:id', protect, superAdminOnly, async (req, res) => {
    try {
        const user = await Staff.findById(req.params.id);
        if (!user) return res.status(404).json({ message: 'User not found' });
        res.json(user);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

router.put('/users/:id', protect, superAdminOnly, async (req, res) => {
    try {
        const { role, permissions, status, eNo, fullName, name } = req.body;
        const user = await Staff.findById(req.params.id);

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (role) user.role = role;
        if (permissions) user.permissions = permissions;
        if (status) user.status = status;
        if (eNo !== undefined) user.eNo = eNo;
        if (fullName !== undefined) user.fullName = fullName;
        if (name !== undefined) user.fullName = name;

        await user.save();
        res.json({ message: 'User updated successfully', user });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Super Admin change user password
// @route   PUT /api/auth/users/:id/password
// @access  Private (Super Admin Only)
router.put('/users/:id/password', protect, superAdminOnly, async (req, res) => {
    try {
        const { password } = req.body;
        const user = await Staff.findById(req.params.id);

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        user.password = password;
        await user.save();

        res.json({ message: 'User password updated successfully' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Super Admin view user password (HASHED)
// @route   GET /api/auth/users/:id/password
// @access  Private (Super Admin Only)
router.get('/users/:id/password', protect, superAdminOnly, async (req, res) => {
    try {
        const user = await Staff.findById(req.params.id).select('+password');
        if (!user) return res.status(404).json({ message: 'User not found' });

        res.json({
            password: user.password,
            note: "Passwords are encrypted (hashed) for security and cannot be shown in plain text. You can however change it to a new one."
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Delete user
// @route   DELETE /api/auth/users/:id
// @access  Private (Super Admin Only)
router.delete('/users/:id', protect, superAdminOnly, async (req, res) => {
    try {
        const user = await Staff.findByIdAndDelete(req.params.id);
        if (!user) return res.status(404).json({ message: 'User not found' });
        res.json({ message: 'User deleted successfully' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// @desc    Get user profile
// @route   GET /api/auth/profile
// @access  Private
// This would need a middleware to protect it
module.exports = router;
