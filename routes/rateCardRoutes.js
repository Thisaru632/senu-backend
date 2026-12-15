const express = require('express');
const router = express.Router();
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const RateCard = require('../models/RateCard');
const RateAdjustment = require('../models/RateAdjustment');
const GlobalSetting = require('../models/GlobalSetting');
const NightSurcharge = require('../models/NightSurcharge');

const os = require('os');

// Use os.tmpdir() for compatibility with serverless environments like Vercel
const upload = multer({ dest: os.tmpdir() });

// Short-lived warm-instance cache for public read-only rate card queries (auto-cleared on any write)
const RATE_CACHE_TTL_MS = 30 * 1000;
const rateCardCache = new Map();
const getCached = (key) => {
    const entry = rateCardCache.get(key);
    if (entry && Date.now() - entry.ts < RATE_CACHE_TTL_MS) return entry.data;
    return null;
};
const setCached = (key, data) => {
    rateCardCache.set(key, { ts: Date.now(), data });
};

router.use((req, res, next) => {
    if (req.method !== 'GET') {
        rateCardCache.clear();
    }
    next();
});

/**
 * @route   GET /api/rate-cards/settings
 * @desc    Get all global settings (like non-peak time charge toggle)
 */
router.get('/settings', async (req, res) => {
    try {
        res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=120');
        const cached = getCached('settings');
        if (cached) return res.json(cached);

        const settings = await GlobalSetting.find().lean();
        const settingsMap = settings.reduce((acc, s) => {
            acc[s.key] = s.value;
            return acc;
        }, {});
        setCached('settings', settingsMap);
        res.json(settingsMap);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   POST /api/rate-cards/settings
 * @desc    Update a global setting
 */
router.post('/settings', async (req, res) => {
    try {
        const { key, value, description } = req.body;
        if (!key) return res.status(400).json({ message: 'Key is required' });

        const setting = await GlobalSetting.findOneAndUpdate(
            { key },
            { value, description, lastUpdated: new Date() },
            { upsert: true, new: true }
        );

        res.json({ message: `Successfully updated ${key}`, setting });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   GET /api/rate-cards/adjust
 * @desc    Get all active rate adjustments
 */
router.get('/adjust', async (req, res) => {
    try {
        res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=120');
        const cached = getCached('adjust');
        if (cached) return res.json(cached);

        const adjustments = await RateAdjustment.find().sort({ lastUpdated: -1 }).lean();
        setCached('adjust', adjustments);
        res.json(adjustments);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   GET /api/rate-cards/categories
 * @desc    Get unique vehicle categories from rate cards
 */
router.get('/categories', async (req, res) => {
    try {
        const categories = await RateCard.distinct('vehicle');
        res.json(categories);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   POST /api/rate-cards/adjust
 * @desc    Add or update a rate adjustment rule
 */
router.post('/adjust', async (req, res) => {
    try {
        const { percentage, fixedAmount, adjustmentType, vehicle, type, validFrom, validTo, category, days, hrs } = req.body;
        console.log('[RateCardRouter] POST /adjust called:', { percentage, fixedAmount, adjustmentType, vehicle, type, category, days, hrs });
        
        const adjType = adjustmentType || 'percentage';
        const pct = parseFloat(percentage) || 0;
        const fixed = parseFloat(fixedAmount) || 0;

        const query = { 
            vehicle: vehicle || 'All', 
            type: type || 'All',
            category: category || 'All',
            days: days || 'All',
            hrs: hrs || 'All',
            minKm: parseInt(req.body.minKm) || 0,
            maxKm: parseInt(req.body.maxKm) || 99999
        };
        const update = {
            adjustmentType: adjType,
            percentage: pct,
            fixedAmount: fixed,
            category: category || 'All',
            days: days || 'All',
            hrs: hrs || 'All',
            minKm: parseInt(req.body.minKm) || 0,
            maxKm: parseInt(req.body.maxKm) || 99999,
            validFrom: validFrom ? new Date(validFrom) : null,
            validTo: validTo ? new Date(validTo) : null,
            lastUpdated: new Date()
        };

        const adjustment = await RateAdjustment.findOneAndUpdate(
            query,
            update,
            { upsert: true, new: true }
        );

        const msg = adjType === 'percentage' 
            ? `Successfully updated ${vehicle || 'All'} adjustment to ${pct}%` 
            : `Successfully updated ${vehicle || 'All'} adjustment to Rs. ${fixed}`;

        res.json({ message: msg, adjustment });
    } catch (err) {
        console.error(`[RateCard] Adjustment error:`, err);
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   DELETE /api/rate-cards/adjust/:id
 * @desc    Reset (delete) a specific adjustment
 */
router.delete('/adjust/:id', async (req, res) => {
    try {
        await RateAdjustment.findByIdAndDelete(req.params.id);
        res.json({ message: 'Adjustment reset successfully' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   PATCH /api/rate-cards/adjust/:id
 * @desc    Update a specific adjustment rule
 */
router.patch('/adjust/:id', async (req, res) => {
    try {
        const { adjustmentType, percentage, fixedAmount, vehicle, type, validFrom, validTo, minKm, maxKm, category, days, hrs } = req.body;
        console.log(`[RateCardRouter] PATCH /adjust/${req.params.id} called with:`, req.body);

        const update = {
            lastUpdated: new Date()
        };

        if (adjustmentType) update.adjustmentType = adjustmentType;
        if (percentage !== undefined) update.percentage = parseFloat(percentage);
        if (fixedAmount !== undefined) update.fixedAmount = parseFloat(fixedAmount);
        if (vehicle) update.vehicle = vehicle;
        if (type) update.type = type;
        if (category) update.category = category;
        if (days) update.days = days;
        if (hrs) update.hrs = hrs;
        if (minKm !== undefined) update.minKm = parseInt(minKm);
        if (maxKm !== undefined) update.maxKm = parseInt(maxKm);
        
        // Handle dates - explicitly allow null
        if (validFrom !== undefined) update.validFrom = validFrom ? new Date(validFrom) : null;
        if (validTo !== undefined) update.validTo = validTo ? new Date(validTo) : null;

        const adjustment = await RateAdjustment.findByIdAndUpdate(
            req.params.id,
            update,
            { new: true }
        );

        if (!adjustment) {
            console.warn(`[RateCard] Adjustment update failed: Rule ${req.params.id} not found`);
            return res.status(404).json({ message: 'Adjustment rule not found' });
        }

        res.json({ message: 'Adjustment rule updated successfully', adjustment });
    } catch (err) {
        console.error(`[RateCard] Update adjustment error for ${req.params.id}:`, err);
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   GET /api/rate-cards/night-surcharge
 * @desc    Get all active night surcharge rules
 */
router.get('/night-surcharge', async (req, res) => {
    try {
        res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=120');
        const cached = getCached('night-surcharge');
        if (cached) return res.json(cached);

        const surcharges = await NightSurcharge.find().sort({ lastUpdated: -1 }).lean();
        setCached('night-surcharge', surcharges);
        res.json(surcharges);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   POST /api/rate-cards/night-surcharge
 * @desc    Add or update a night surcharge rule
 */
router.post('/night-surcharge', async (req, res) => {
    try {
        const { vehicle, type, minKm, maxKm, startTime, endTime, amount } = req.body;
        console.log('[RateCardRouter] POST /night-surcharge called:', req.body);
        
        const amt = parseFloat(amount);
        if (isNaN(amt)) return res.status(400).json({ message: 'Invalid amount' });

        // Update if all filters match exactly, otherwise create new
        const query = { 
            vehicle: vehicle || 'All', 
            type: type || 'All',
            minKm: parseInt(minKm) || 0,
            maxKm: parseInt(maxKm) || 99999,
            startTime: startTime || '00:00',
            endTime: endTime || '04:00'
        };

        const update = {
            amount: amt,
            lastUpdated: new Date()
        };

        const result = await NightSurcharge.findOneAndUpdate(
            query,
            update,
            { upsert: true, new: true }
        );

        res.json({ message: `Successfully added/updated night surcharge rule`, result });
    } catch (err) {
        console.error(`[RateCard] Night surcharge error:`, err);
        res.status(500).json({ message: err.message });
    }
});

router.delete('/night-surcharge/:id', async (req, res) => {
    try {
        await NightSurcharge.findByIdAndDelete(req.params.id);
        res.json({ message: 'Night surcharge rule removed successfully' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   PATCH /api/rate-cards/night-surcharge/:id
 * @desc    Update status of a specific night surcharge rule
 */
router.patch('/night-surcharge/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const updateData = { ...req.body, lastUpdated: new Date() };
        
        // If status is provided, validate it
        if (updateData.status && !['Active', 'Inactive'].includes(updateData.status)) {
            return res.status(400).json({ message: 'Invalid status' });
        }

        // Convert types to numbers where needed and handle NaN
        if (updateData.minKm !== undefined) updateData.minKm = parseInt(updateData.minKm) || 0;
        if (updateData.maxKm !== undefined) updateData.maxKm = parseInt(updateData.maxKm) || 99999;
        if (updateData.amount !== undefined) updateData.amount = parseFloat(updateData.amount) || 0;

        const updatedRule = await NightSurcharge.findByIdAndUpdate(
            id, 
            updateData, 
            { new: true }
        );

        if (!updatedRule) {
            console.warn(`[RateCard] Night surcharge update failed: Rule ${id} not found`);
            return res.status(404).json({ message: 'Night surcharge rule not found' });
        }

        console.log(`[RateCard] Successfully updated night surcharge rule: ${id}`);
        res.json({ message: 'Night surcharge rule updated successfully', result: updatedRule });
    } catch (err) {
        console.error(`[RateCard] Night surcharge update error for ${req.params.id}:`, err);
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   GET /api/rate-cards
 * @desc    Get all rate card entries with optional status filter
 */
router.get('/', async (req, res) => {
    try {
        const { status } = req.query;
        const filter = status ? { status } : {};
        if (status === 'Approved') {
            res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=120');
            const cached = getCached('approved_cards');
            if (cached) return res.json(cached);
        }
        const rateCards = await RateCard.find(filter).sort({ createdAt: -1 }).lean();
        if (status === 'Approved') {
            setCached('approved_cards', rateCards);
        }
        res.json(rateCards);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   PATCH /api/rate-cards/:id/status
 * @desc    Update status of a rate card
 */
router.patch('/:id/status', async (req, res) => {
    console.log(`[RateCard] Status update request for ${req.params.id} to ${req.body.status}`);
    try {
        const { status } = req.body;
        if (!['Approved', 'Rejected', 'Pending'].includes(status)) {
            return res.status(400).json({ message: 'Invalid status' });
        }

        const rateCard = await RateCard.findById(req.params.id);
        if (!rateCard) {
            console.log(`[RateCard] Not found: ${req.params.id}`);
            return res.status(404).json({ message: 'Rate card not found' });
        }

        rateCard.status = status;
        await rateCard.save();

        console.log(`[RateCard] Successfully updated ${req.params.id} to ${status}`);
        res.json({ message: `Rate card status updated to ${status}`, rateCard });
    } catch (err) {
        console.error(`[RateCard] Update error:`, err);
        res.status(500).json({ message: err.message });
    }
});

/**
 * @route   POST /api/rate-cards/upload
 * @desc    Upload CSV and parse into RateCard collection
 */
router.post('/upload', upload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
    }

    const csv = require('csv-parser');
    const results = [];
    fs.createReadStream(req.file.path)
        .pipe(csv())
        .on('data', (data) => results.push(data))
        .on('error', (error) => {
            console.error('CSV Parsing Error:', error);
            res.status(500).json({ message: 'Error parsing CSV file' });
        })
        .on('end', async () => {
            try {
                if (results.length === 0) {
                    fs.unlinkSync(req.file.path);
                    return res.status(400).json({ message: 'CSV file is empty' });
                }

                // Map CSV data to our RateCard schema
                // Mapping handles variations in header names based on common exports
                const formattedData = results
                    .map((row, index) => {
                        if (index === 0) {
                            console.log('[RateCardUpload] First row keys:', Object.keys(row));
                        }
                        const getVal = (possibleNames) => {
                            const key = Object.keys(row).find(k => {
                                // Remove BOM and non-printable characters, then normalize spaces
                                const cleanK = k.replace(/[^\x20-\x7E\s]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
                                return possibleNames.some(name => {
                                    const cleanName = name.toLowerCase().replace(/\s+/g, ' ').trim();
                                    return cleanK === cleanName || cleanK.includes(cleanName);
                                });
                            });
                            return key ? row[key]?.trim() : null;
                        };

                        // Clean numeric values (remove LKR, commas, etc.)
                        const cleanNum = (val) => {
                            if (!val) return 0;
                            // Remove anything that isn't a digit, dot or minus sign
                            const cleaned = val.toString().replace(/[^\d.-]/g, '');
                            return parseFloat(cleaned) || 0;
                        };

                        const vehicle = getVal(['vehicle', 'Vehicle', 'Model', 'Vehicle Name']) || 'Unknown';
                        const ratePercent = getVal(['rate %', 'Rate %', 'rate_percent', 'rate percentage']) || '100%';
                        const hrs = parseInt(getVal(['hrs', 'Hrs', 'Hours', 'Hour', 'no of hrs'])) || 0;

                        // Guideline 1: Nano and SUV must be removed
                        if (['nano', 'suv'].includes(vehicle.toLowerCase().trim())) return null;

                        // Guideline 2: Get only 100% rates
                        if (ratePercent !== '100%' && ratePercent !== '100') return null;

                        // Guideline 3: 28h, 52h, 76h packages must be removed
                        if ([28, 52, 76].includes(hrs)) return null;

                        return {
                            type: getVal(['type', 'Type', 'trip type', 'Trip']) || 'Return',
                            category: getVal(['category', 'Category', 'Vehicle Category', 'Cat']),
                            vehicle: vehicle,
                            days: parseInt(getVal(['days', 'Days', 'Day', 'no of days', 'Duration (Days)'])) || 1,
                            km: parseInt(getVal(['km', 'KM', 'Distance', 'km limit', 'KM Limit'])) || 0,
                            hrs: hrs,
                            ratePercent: ratePercent,
                            rateAmount: cleanNum(getVal(['rate', 'Rate', 'Amount', 'Basic Rate', 'package rate', 'Basic Package Rate'])),
                            extraKMRate: cleanNum(getVal(['extra km', 'Extra KM', 'km_rate', 'ext km', 'ext_km', 'ext. km', 'ext.km', 'Extra KM Rate', 'KM Rate', 'pk rate', 'price/km', 'per km', 'Extra KM Charge', 'extra km fee', 'rate per km', 'per km rate'])) ,
                            extraHrRate1: cleanNum(getVal(['extra hr', 'Extra Hr', 'hr_rate_1', 'Ext Hrs', 'ext hr', 'ext. hr', 'Extra Hour Rate', 'Extra Hr Rate', 'Price/Hr', 'Extra Hr Fee'])),
                            extraHrRate2: cleanNum(getVal(['extra hr 2', 'Extra Hr 2', 'hr_rate_2', 'ext hr 2', 'ext. hr 2', 'Extra Hour Rate 2', 'Extra Hr Rate 2', 'Extra Hr Fee 2'])),
                            status: getVal(['status', 'Status', 'state', 'Approval Status']) || 'Approved'
                        };
                    })
                    .filter(item => item !== null);

                // Option: Clear existing data before inserting new ones from manage page
                // This makes it a "replacement" upload which is usually what's wanted for rate cards
                await RateCard.deleteMany({});

                await RateCard.insertMany(formattedData);

                // Clean up uploaded file
                fs.unlinkSync(req.file.path);

                res.status(201).json({
                    message: 'Rate card updated successfully',
                    count: formattedData.length
                });
            } catch (err) {
                console.error('Database Error:', err);
                if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
                res.status(500).json({ message: 'Error saving data to database: ' + err.message });
            }
        });
});


/**
 * @route   DELETE /api/rate-cards
 * @desc    Clear all rate card entries
 */
router.delete('/', async (req, res) => {
    try {
        await RateCard.deleteMany({});
        res.json({ message: 'Rate card cleared successfully' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;
