const mongoose = require('mongoose');

const pushSubscriptionSchema = new mongoose.Schema(
    {
        endpoint: {
            type: String,
            required: true,
            unique: true,
            index: true,
        },
        keys: {
            p256dh: { type: String, required: true },
            auth: { type: String, required: true },
        },
        staffId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Staff',
            index: true,
        },
        userAgent: {
            type: String,
            default: '',
        },
    },
    { timestamps: true }
);

module.exports =
    mongoose.models.PushSubscription ||
    mongoose.model('PushSubscription', pushSubscriptionSchema);
