const mongoose = require('mongoose');

const attendanceChangeLogSchema = new mongoose.Schema({
    action: {
        type: String,
        enum: ['Time Edited', 'Record Created', 'Approved', 'Approval Revoked', 'Record Deleted'],
        required: true,
    },
    changedBy: {
        staffId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Staff',
            default: null,
        },
        name: {
            type: String,
            default: 'Unknown User',
        },
        eNo: {
            type: String,
            default: '',
        },
        email: {
            type: String,
            default: '',
        },
        role: {
            type: String,
            default: '',
        },
    },
    targetUser: {
        staffId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Staff',
            default: null,
        },
        name: {
            type: String,
            required: true,
        },
        eNo: {
            type: String,
            default: 'N/A',
        },
        email: {
            type: String,
            default: '',
        },
    },
    attendanceId: {
        type: String,
        default: '',
    },
    attendanceDate: {
        type: String,
        required: true,
    },
    changes: [
        {
            field: { type: String, required: true },
            oldValue: { type: String, default: '-' },
            newValue: { type: String, default: '-' },
        },
    ],
    summary: {
        type: String,
        default: '',
    },
}, { timestamps: true });

attendanceChangeLogSchema.index({ createdAt: -1 });
attendanceChangeLogSchema.index({ attendanceDate: -1 });

module.exports = mongoose.model('AttendanceChangeLog', attendanceChangeLogSchema);
