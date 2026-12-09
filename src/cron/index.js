import cron from 'node-cron';
import { sync52WeekStats } from '../services/statsService.js';
import { sync52WeekMarketBreadth, syncIntradayMarketBreadth } from '../services/marketBreadthService.js';
import { syncSectorHistoryCache } from '../services/sectorRotationService.js';
import { intiateAccessTokenReq } from '../ws/utils.js';

const getIstNow = () => new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));

const isNseIntradayWindowIst = () => {
    const ist = getIstNow();
    const day = ist.getDay();
    if (day === 0 || day === 6) return false;
    const mins = ist.getHours() * 60 + ist.getMinutes();
    return mins >= 9 * 60 + 20 && mins <= 15 * 60 + 35;
};

const setupCronJobs = () => {
    const isHostedOrExplicit =
        process.env.ENABLE_CRON_JOBS === 'true' ||
        process.env.NODE_ENV === 'production';

    if (!isHostedOrExplicit) {
        console.log('ℹ️ Cron & startup syncs disabled in local dev (handled by hosted backend). Set ENABLE_CRON_JOBS=true to enable locally.');
        return;
    }

    // Schedule task to run at 8:00 AM on weekdays (Monday to Friday)
    cron.schedule('0 8 * * 1-6', async () => {
        console.log('⏰ Running 52-week stats sync cron job...');
        try {
            await sync52WeekStats();
            console.log('✅ 52-week stats sync cron job completed.');
        } catch (error) {
            console.error('❌ Error in 52-week stats sync cron job:', error);
        }
    }, {
        scheduled: true,
        timezone: "Asia/Kolkata" // Assuming IST based on user location/context, or default to system time
    });
    // Schedule task to run at 8:30 AM on weekdays (Monday to Friday)
    cron.schedule('30 8 * * 1-6', async () => {
        console.log('⏰ Running 52-week market breadth sync cron job...');
        try {
            await sync52WeekMarketBreadth();
            console.log('✅ 52-week market breadth sync cron job completed.');
            await syncSectorHistoryCache();
            console.log('✅ Sector rotation history sync cron job completed.');
        } catch (error) {
            console.error('❌ Error in 52-week market breadth sync cron job:', error);
        }
    }, {
        scheduled: true,
        timezone: "Asia/Kolkata"
    });

    // Schedule task to run at 9:00 AM and 9:15 AM on weekdays (Monday to Friday)
    cron.schedule('0,10,15 9 * * 1-5', async () => {
        console.log('⏰ Running Upstox token initiation cron job...');
        try {
            await intiateAccessTokenReq();
            console.log('✅ Upstox token initiation cron job completed.');
        } catch (error) {
            console.error('❌ Error in Upstox token initiation cron job:', error);
        }
    }, {
        scheduled: true,
        timezone: "Asia/Kolkata"
    });

    // Intraday Market Breadth auto-sync every 15 mins during market hours (9:20 AM - 3:35 PM IST, Mon-Fri)
    cron.schedule('*/15 9-15 * * 1-5', async () => {
        if (!isNseIntradayWindowIst()) return;
        console.log('⏰ Running intraday Market Breadth auto-sync...');
        try {
            await syncIntradayMarketBreadth();
            console.log('✅ Intraday Market Breadth auto-sync completed.');
        } catch (error) {
            console.error('❌ Error in intraday Market Breadth auto-sync:', error);
        }
    }, {
        scheduled: true,
        timezone: "Asia/Kolkata"
    });

    // Post-market EOD Stats, Market Breadth & Sector History sync at 3:45 PM IST (Mon-Fri)
    cron.schedule('45 15 * * 1-5', async () => {
        console.log('⏰ Running post-market EOD Stats & Market Breadth sync...');
        try {
            await sync52WeekStats();
            await sync52WeekMarketBreadth();
            await syncSectorHistoryCache();
            console.log('✅ Post-market EOD Stats & Market Breadth sync completed.');
        } catch (error) {
            console.error('❌ Error in post-market EOD sync:', error);
        }
    }, {
        scheduled: true,
        timezone: "Asia/Kolkata"
    });

    // Startup catch-up sync (in case backend started after 8:00/8:30 AM and missed prior EOD / today's intraday)
    setTimeout(async () => {
        try {
            await sync52WeekStats();
            await sync52WeekMarketBreadth();
            if (isNseIntradayWindowIst()) {
                await syncIntradayMarketBreadth();
            }
        } catch (error) {
            console.error('❌ Error in startup Stats & Market Breadth catch-up sync:', error);
        }
    }, 5000);

    console.log('✅ Cron jobs scheduled: 52-week stats (8:00 AM), MM & Sector (8:30 AM), Intraday MM (every 15m 9:20-15:35), EOD MM (15:45), Token (9:00/10/15 AM).');
};

export default setupCronJobs;
