const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const express = require('express');
const cors = require('cors');

const app = express();

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
app.use('/uploads', express.static(path.join(__dirname, '../public/uploads')));

// Health check & ping routes (before DB middleware so probes do not force DB cold starts)
const rootHandler = (req, res) => {
    res.json({
        message: "Senu Cabs API is running!",
        status: "Healthy",
        version: "1.0.0",
        path: req.url
    });
};

app.get('/api/ping', (req, res) => res.json({ message: 'pong' }));
app.get('/', rootHandler);
app.get('/api', rootHandler);
app.get('/api/index', rootHandler);

const connectDB = require("../config/db");

// Middleware to ensure DB connection before handling request
app.use(async (req, res, next) => {
    try {
        await connectDB();
        next();
    } catch (err) {
        res.status(500).json({
            message: "Database connection failed",
            error: err.message
        });
    }
});

// Routes - adjusted paths for api/ directory
const bookingRoutes = require('../routes/bookingRoutes');
const contactRoutes = require('../routes/contactRoute');
const authRoutes = require('../routes/authRoutes');
const rateCardRoutes = require('../routes/rateCardRoutes');
const tourPackageRoutes = require('../routes/tourPackageRoutes');
const promoCodeRoutes = require('../routes/promoCodeRoutes');
const customerRoutes = require('../routes/customerRoutes');
const staffGuideRoutes = require('../routes/staffGuideRoutes');
const cabServiceRoutes = require('../routes/cabServiceRoutes');
const cabRateRoutes = require('../routes/cabRateRoutes');
const simRoutes = require('../routes/simRoutes');
const vehicleRegistrationRoutes = require('../routes/vehicleRegistrationRoutes');
const linksRoutes = require('../routes/links');
const superTeamRoutes = require('../routes/superTeamRoutes');
const officeAssetRoutes = require('../routes/officeAssetRoutes');
const dispatchViewRoutes = require('../routes/dispatchViewRoutes');
const inquiryViewRoutes = require('../routes/inquiryViewRoutes');
const quotationRoutes = require('../routes/quotationRoutes');


app.use('/api/bookings', bookingRoutes);
app.use('/api/contacts', contactRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/rate-cards', rateCardRoutes);
app.use('/api/tour-packages', tourPackageRoutes);
app.use('/api/promo-codes', promoCodeRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/staff-guides', staffGuideRoutes);
app.use('/api/cab-service', cabServiceRoutes);
app.use('/api/cab-rates', cabRateRoutes);
app.use('/api/sims', simRoutes);
app.use('/api/vehicle-registrations', vehicleRegistrationRoutes);
app.use('/api/links', linksRoutes);
app.use('/api/super-team', superTeamRoutes);
app.use('/api/office-assets', officeAssetRoutes);
app.use('/api/dispatch-view', dispatchViewRoutes);
app.use('/api/inquiry-view', inquiryViewRoutes);
app.use('/api/quotations', quotationRoutes);



// Catch-all 404 for API routes
app.use((req, res) => {
    console.log(`404: ${req.method} ${req.url}`);
    res.status(404).json({
        message: `Route ${req.originalUrl} not found`,
        debug: {
            url: req.url,
            path: req.path,
            originalUrl: req.originalUrl
        }
    });
});

// Export the app for Vercel
module.exports = app;

// For local development
if (require.main === module || (require.main && require.main.filename && require.main.filename.endsWith('server.js'))) {
    const PORT = process.env.PORT || 5000;
    app.listen(PORT, () => {
        console.log(`Server is running on port ${PORT}`);
        // Connect to DB after starting the server
        connectDB().catch(err => {
            console.error('Initial MongoDB connection failed:', err);
        });
    });
}

