const mongoose = require('mongoose');

const leaveRequestSchema = new mongoose.Schema({
    staffId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Staff',
        default: null,
    },
    eNo: {
        type: String,
        required: true,
        trim: true,
    },
    staffName: {
        type: String,
        required: true,
        trim: true,
    },
    staffEmail: {
        type: String,
        default: '',
        trim: true,
    },
    avatar: {
        type: String,
        default: '',
    },
    leaveType: {
        type: String,
        enum: ['Annual', 'Casual', 'Medical', 'Short Leave', 'Emergency', 'Unpaid'],
        default: 'Casual',
    },
    fromDate: {
        type: String,
        required: true,
    },
    toDate: {
        type: String,
        required: true,
    },
    period: {
        type: String,
        enum: ['Full Day', 'Half Day (Morning)', 'Half Day (Evening)'],
        default: 'Full Day',
    },
    daysCount: {
        type: Number,
        default: 1,
    },
    reason: {
        type: String,
        default: '',
    },
    appliedDate: {
        type: String,
        required: true,
    },
    status: {
        type: String,
        enum: ['Pending', 'Approved', 'Rejected'],
        default: 'Pending',
    },
    approvedBy: {
        type: String,
        default: '',
    },
    approvedAt: {
        type: String,
        default: '',
    },
    hrNotes: {
        type: String,
        default: '',
    },
}, { timestamps: true });

leaveRequestSchema.index({ createdAt: -1 });
leaveRequestSchema.index({ status: 1, fromDate: -1 });

module.exports = mongoose.model('LeaveRequest', leaveRequestSchema);
