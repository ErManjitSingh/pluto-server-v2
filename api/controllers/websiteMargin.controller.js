import WebsiteMargin from '../models/websiteMargin.model.js';
import GlobalToggle from '../models/globaltoggle.model.js';

const WEBSITE_TOGGLE_NAME = 'websiteGlobalToggle';

export const createMargin = async (req, res) => {
    try {
        const { state, firstQuoteMargins } = req.body;

        if (!state) {
            return res.status(400).json({ message: 'State is required' });
        }

        if (!firstQuoteMargins) {
            return res.status(400).json({ message: 'firstQuoteMargins is required' });
        }

        const existingMargin = await WebsiteMargin.findOne({ state });
        if (existingMargin) {
            return res.status(400).json({
                message: `Margin settings already exist for ${state}. Use update API instead.`
            });
        }

        const newMargin = new WebsiteMargin({ state, firstQuoteMargins });
        const savedMargin = await newMargin.save();
        return res.status(201).json({
            status: 'success',
            data: savedMargin
        });
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

export const updateMargin = async (req, res) => {
    try {
        const { state } = req.params;
        const { firstQuoteMargins } = req.body;

        if (!state) {
            return res.status(400).json({ message: 'State is required' });
        }

        if (!firstQuoteMargins) {
            return res.status(400).json({ message: 'firstQuoteMargins is required' });
        }

        const updatedMargin = await WebsiteMargin.findOneAndUpdate(
            { state },
            { firstQuoteMargins },
            {
                new: true,
                runValidators: true
            }
        );

        if (!updatedMargin) {
            return res.status(404).json({
                message: `No margin settings found for ${state}`
            });
        }

        return res.status(200).json({
            status: 'success',
            data: updatedMargin
        });
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

export const getMarginByState = async (req, res) => {
    try {
        const { state } = req.params;

        if (!state) {
            return res.status(400).json({ message: 'State is required' });
        }

        const margin = await WebsiteMargin.findOne({ state });
        if (!margin) {
            return res.status(404).json({ message: `No margin settings found for ${state}` });
        }

        return res.status(200).json({
            status: 'success',
            data: margin
        });
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

export const getMargin = async (req, res) => {
    try {
        const { state } = req.query;

        if (state) {
            const margin = await WebsiteMargin.findOne({ state });
            if (!margin) {
                return res.status(404).json({ message: `No margin settings found for ${state}` });
            }
            return res.status(200).json({
                status: 'success',
                data: margin
            });
        }

        const margins = await WebsiteMargin.find();
        if (!margins.length) {
            return res.status(404).json({ message: 'No margin settings found' });
        }
        return res.status(200).json({
            status: 'success',
            data: margins
        });
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

export const updateGlobalMargin = async (req, res) => {
    try {
        const { firstQuoteMargins } = req.body;

        if (!firstQuoteMargins) {
            return res.status(400).json({
                message: 'firstQuoteMargins is required'
            });
        }

        const result = await WebsiteMargin.updateMany(
            {},
            { $set: { firstQuoteMargins } },
            { runValidators: true }
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({
                message: 'No margin settings found to update'
            });
        }

        const updatedMargins = await WebsiteMargin.find();

        return res.status(200).json({
            status: 'success',
            message: `Successfully updated ${result.modifiedCount} state(s)`,
            data: {
                matchedCount: result.matchedCount,
                modifiedCount: result.modifiedCount,
                margins: updatedMargins
            }
        });
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

export const getGlobalToggle = async (req, res) => {
    try {
        let globalToggle = await GlobalToggle.findOne({ name: WEBSITE_TOGGLE_NAME });

        if (!globalToggle) {
            globalToggle = await GlobalToggle.create({
                name: WEBSITE_TOGGLE_NAME,
                toggle: false
            });
        }

        return res.status(200).json({
            status: 'success',
            data: {
                toggle: globalToggle.toggle
            }
        });
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

export const updateGlobalToggle = async (req, res) => {
    try {
        const { toggle } = req.body;

        if (toggle === undefined || toggle === null) {
            return res.status(400).json({
                message: 'Toggle value is required'
            });
        }

        let toggleValue;
        if (typeof toggle === 'boolean') {
            toggleValue = toggle;
        } else if (typeof toggle === 'string') {
            const lowerToggle = toggle.toLowerCase().trim();
            if (lowerToggle === 'yes' || lowerToggle === 'true' || lowerToggle === '1') {
                toggleValue = true;
            } else if (lowerToggle === 'no' || lowerToggle === 'false' || lowerToggle === '0') {
                toggleValue = false;
            } else {
                return res.status(400).json({
                    message: 'Invalid toggle value. Accepted values: yes/no, true/false, or 1/0'
                });
            }
        } else if (typeof toggle === 'number') {
            toggleValue = toggle === 1;
        } else {
            return res.status(400).json({
                message: 'Invalid toggle value type. Accepted types: boolean, string (yes/no), or number (1/0)'
            });
        }

        const updatedToggle = await GlobalToggle.findOneAndUpdate(
            { name: WEBSITE_TOGGLE_NAME },
            { toggle: toggleValue },
            {
                new: true,
                upsert: true,
                runValidators: true
            }
        );

        return res.status(200).json({
            status: 'success',
            message: `Global toggle updated to ${toggleValue ? 'ON' : 'OFF'}`,
            data: {
                toggle: updatedToggle.toggle
            }
        });
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};
