const mongoose = require('mongoose');

const quotationSchema = new mongoose.Schema({
    quotationNo: {
        type: String,
        required: true,
        trim: true,
    },
    date: {
        type: String,
        required: true,
    },
    dueDate: {
        type: String,
        default: '',
    },
    customerId: {
        type: String,
        default: '',
        trim: true,
    },
    billTo: {
        type: String,
        required: true,
        trim: true,
    },
    fromLocation: {
        type: String,
        default: '',
        trim: true,
    },
    toLocation: {
        type: String,
        default: '',
        trim: true,
    },
    description: {
        type: String,
        default: '',
        trim: true,
    },
    vehicle: {
        type: String,
        required: true,
        trim: true,
    },
    extraKm: {
        type: String,
        default: '0.00',
        trim: true,
    },
    extraHrs: {
        type: String,
        default: '0.00',
        trim: true,
    },
    subtotal: {
        type: Number,
        default: 0,
    },
    amount: {
        type: Number,
        required: true,
        default: 0,
    },
    discount: {
        type: Number,
        default: 0,
    },
    termsAndConditions: {
        type: [String],
        default: [],
    },
    items: [
        {
            vehicle: { type: String, required: true, trim: true },
            description: { type: String, default: '', trim: true },
            extraKm: { type: String, default: '0.00', trim: true },
            extraHrs: { type: String, default: '0.00', trim: true },
            amount: { type: Number, default: 0 },
        },
    ],
    createdBy: {
        type: String,
        default: '',
    },
}, { timestamps: true });

quotationSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Quotation', quotationSchema);
