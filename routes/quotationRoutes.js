const express = require('express');
const router = express.Router();
const Quotation = require('../models/Quotation');

// GET all quotations (newest first)
router.get('/', async (req, res) => {
    try {
        const quotations = await Quotation.find({}).sort({ createdAt: -1 }).lean();
        res.json(quotations);
    } catch (err) {
        console.error('Fetch quotations error:', err);
        res.status(500).json({ message: 'Failed to fetch quotations' });
    }
});

// POST create a new quotation
router.post('/', async (req, res) => {
    try {
        const {
            quotationNo,
            date,
            dueDate,
            customerId,
            billTo,
            fromLocation,
            toLocation,
            description,
            vehicle,
            extraKm,
            extraHrs,
            amount,
            createdBy,
        } = req.body;

        if (!quotationNo || !date || !billTo || !vehicle) {
            return res.status(400).json({ message: 'Quotation No, Date, Bill To, and Vehicle are required' });
        }

        const created = await Quotation.create({
            quotationNo: String(quotationNo).trim(),
            date: String(date),
            dueDate: dueDate ? String(dueDate) : '',
            customerId: customerId ? String(customerId).trim() : '',
            billTo: String(billTo).trim(),
            fromLocation: fromLocation ? String(fromLocation).trim() : '',
            toLocation: toLocation ? String(toLocation).trim() : '',
            description: description ? String(description).trim() : '',
            vehicle: String(vehicle).trim(),
            extraKm: extraKm !== undefined && extraKm !== '' ? String(extraKm).trim() : '0.00',
            extraHrs: extraHrs !== undefined && extraHrs !== '' ? String(extraHrs).trim() : '0.00',
            amount: Number(amount) || 0,
            createdBy: createdBy ? String(createdBy) : '',
        });

        res.status(201).json(created);
    } catch (err) {
        console.error('Create quotation error:', err);
        res.status(500).json({ message: err.message || 'Failed to create quotation' });
    }
});

// PUT update an existing quotation
router.put('/:id', async (req, res) => {
    try {
        const updated = await Quotation.findByIdAndUpdate(
            req.params.id,
            {
                quotationNo: req.body.quotationNo,
                date: req.body.date,
                dueDate: req.body.dueDate || '',
                customerId: req.body.customerId || '',
                billTo: req.body.billTo,
                fromLocation: req.body.fromLocation || '',
                toLocation: req.body.toLocation || '',
                description: req.body.description || '',
                vehicle: req.body.vehicle,
                extraKm: req.body.extraKm !== undefined && req.body.extraKm !== '' ? String(req.body.extraKm) : '0.00',
                extraHrs: req.body.extraHrs !== undefined && req.body.extraHrs !== '' ? String(req.body.extraHrs) : '0.00',
                amount: Number(req.body.amount) || 0,
            },
            { new: true }
        ).lean();

        if (!updated) {
            return res.status(404).json({ message: 'Quotation not found' });
        }

        res.json(updated);
    } catch (err) {
        console.error('Update quotation error:', err);
        res.status(500).json({ message: err.message || 'Failed to update quotation' });
    }
});

// DELETE a quotation
router.delete('/:id', async (req, res) => {
    try {
        const deleted = await Quotation.findByIdAndDelete(req.params.id);
        if (!deleted) {
            return res.status(404).json({ message: 'Quotation not found' });
        }
        res.json({ message: 'Quotation deleted successfully' });
    } catch (err) {
        console.error('Delete quotation error:', err);
        res.status(500).json({ message: err.message || 'Failed to delete quotation' });
    }
});

module.exports = router;
