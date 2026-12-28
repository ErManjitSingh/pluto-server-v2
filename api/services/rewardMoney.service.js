import AppUser from '../models/appUser.model.js';
import Lead from '../models/lead.model.js';
import { getRewardMoneyForMobile, normalizeAppMobile } from './appUser.service.js';

/** Rupees an app user earns for each post. */
export const POST_REWARD_MONEY = 50;

const MAX_SYNC_ATTEMPTS = 3;

/** Atomically add (or subtract) reward money. The balance never goes below 0. */
export async function changeAppUserReward(appUserId, amount) {
  return AppUser.findByIdAndUpdate(
    appUserId,
    [{ $set: { rewardMoney: { $max: [0, { $add: [{ $ifNull: ['$rewardMoney', 0] }, amount] }] } } }],
    { new: true }
  );
}

/** Lead mobiles are stored as typed, so match the last 10 digits with any separators. */
function leadMobileRegex(mobile) {
  return new RegExp(`${mobile.split('').join('\\D*')}\\D*$`);
}

/**
 * Copy the app user's current reward money to their open leads.
 * Converted leads keep the amount they had when they converted.
 * Never throws: the balance on appUsers is already saved, and the next sync corrects the leads.
 */
export async function syncRewardMoneyToOpenLeads(rawMobile) {
  try {
    const mobile = normalizeAppMobile(rawMobile);
    if (!mobile) return;

    let rewardMoney = await getRewardMoneyForMobile(mobile);
    for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS; attempt += 1) {
      await Lead.updateMany(
        { mobile: { $regex: leadMobileRegex(mobile) }, converted: { $ne: true } },
        { $set: { rewardMoney } },
        { timestamps: false }
      );
      // Another post may have been added or deleted while the leads were updating.
      const latest = await getRewardMoneyForMobile(mobile);
      if (latest === rewardMoney) return;
      rewardMoney = latest;
    }
  } catch (error) {
    console.error('Lead reward money sync failed:', error?.message || error);
  }
}

/** Re-read reward money for one open lead, used when its mobile number is corrected. */
export async function refreshLeadRewardMoney(leadId, mobile) {
  try {
    const rewardMoney = await getRewardMoneyForMobile(mobile);
    await Lead.updateOne({ _id: leadId, converted: { $ne: true } }, { $set: { rewardMoney } });
  } catch (error) {
    console.error('Lead reward money refresh failed:', error?.message || error);
  }
}
