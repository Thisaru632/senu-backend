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

const normalizeItems = (body) => {
    if (Array.isArray(body.items) && body.items.length > 0) {
        return body.items
            .filter((it) => it && String(it.vehicle || '').trim())
            .map((it) => ({
                vehicle: String(it.vehicle).trim(),
                description: it.description ? String(it.description).trim() : '',
                extraKm: it.extraKm !== undefined && it.extraKm !== '' ? String(it.extraKm).trim() : '0.00',
                extraHrs: it.extraHrs !== undefined && it.extraHrs !== '' ? String(it.extraHrs).trim() : '0.00',
                amount: Number(it.amount) || 0,
            }));
    }
    if (body.vehicle && String(body.vehicle).trim()) {
        return [
            {
                vehicle: String(body.vehicle).trim(),
                description: body.description ? String(body.description).trim() : '',
                extraKm: body.extraKm !== undefined && body.extraKm !== '' ? String(body.extraKm).trim() : '0.00',
                extraHrs: body.extraHrs !== undefined && body.extraHrs !== '' ? String(body.extraHrs).trim() : '0.00',
                amount: Number(body.amount) || 0,
            },
        ];
    }
    return [];
};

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
            createdBy,
        } = req.body;

        const items = normalizeItems(req.body);

        if (!quotationNo || !date || !billTo || items.length === 0) {
            return res.status(400).json({ message: 'Quotation No, Date, Bill To, and at least one Vehicle are required' });
        }

        const parsedSubtotal = Number(req.body.subtotal);
        const subtotalAmount =
            req.body.subtotal !== undefined && req.body.subtotal !== '' && !isNaN(parsedSubtotal)
                ? Math.max(0, parsedSubtotal)
                : 0;
        const discountVal = Math.max(0, Number(req.body.discount) || 0);
        const parsedTotal = Number(req.body.amount);
        const finalTotal =
            req.body.amount !== undefined && req.body.amount !== '' && !isNaN(parsedTotal)
                ? Math.max(0, parsedTotal)
                : 0;
        const terms = Array.isArray(req.body.termsAndConditions)
            ? req.body.termsAndConditions.map((t) => String(t).trim()).filter(Boolean)
            : [];
        const first = items[0];

        const created = await Quotation.create({
            quotationNo: String(quotationNo).trim(),
            date: String(date),
            dueDate: dueDate ? String(dueDate) : '',
            customerId: customerId ? String(customerId).trim() : '',
            billTo: String(billTo).trim(),
            fromLocation: fromLocation ? String(fromLocation).trim() : '',
            toLocation: toLocation ? String(toLocation).trim() : '',
            description: first.description,
            vehicle: items.map((it) => it.vehicle).join(', '),
            extraKm: first.extraKm,
            extraHrs: first.extraHrs,
            subtotal: subtotalAmount,
            amount: finalTotal,
            discount: discountVal,
            termsAndConditions: terms,
            items,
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
        const items = normalizeItems(req.body);
        if (items.length === 0) {
            return res.status(400).json({ message: 'At least one Vehicle is required' });
        }
        const parsedSubtotal = Number(req.body.subtotal);
        const subtotalAmount =
            req.body.subtotal !== undefined && req.body.subtotal !== '' && !isNaN(parsedSubtotal)
                ? Math.max(0, parsedSubtotal)
                : 0;
        const discountVal = Math.max(0, Number(req.body.discount) || 0);
        const parsedTotal = Number(req.body.amount);
        const finalTotal =
            req.body.amount !== undefined && req.body.amount !== '' && !isNaN(parsedTotal)
                ? Math.max(0, parsedTotal)
                : 0;
        const terms = Array.isArray(req.body.termsAndConditions)
            ? req.body.termsAndConditions.map((t) => String(t).trim()).filter(Boolean)
            : [];
        const first = items[0];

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
                description: first.description,
                vehicle: items.map((it) => it.vehicle).join(', '),
                extraKm: first.extraKm,
                extraHrs: first.extraHrs,
                subtotal: subtotalAmount,
                amount: finalTotal,
                discount: discountVal,
                termsAndConditions: terms,
                items,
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
