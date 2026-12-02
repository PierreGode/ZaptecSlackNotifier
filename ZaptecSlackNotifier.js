//@Created By Pierre Gode
const axios = require("axios");
const { WebClient } = require('@slack/web-api');
require('dotenv').config();
const config = require('./config');
const { getArchivedSessions, safeZaptecError, DAY_MS } = require('./archivedSessions');


// Get configuration from environment variables
const USERNAME = process.env.ZAPTEC_USERNAME;
const PASSWORD = process.env.ZAPTEC_PASSWORD;
const SLACK_WEBHOOK_URL = process.env.SLACK_WEBHOOK_URL;
const SLACK_WEBHOOK_PRIVATE_URL = process.env.SLACK_WEBHOOK_PRIVATE_URL;
const SLACKBOT_NAME = process.env.SLACKBOT_NAME;
const SLACKBOT_ICON = process.env.SLACKBOT_ICON;
const SLACK_TOKEN = process.env.SLACK_TOKEN;
const slackClient = new WebClient(SLACK_TOKEN);
const COMPANY_NAME = process.env.COMPANY_NAME;
const EXCLUDE_DEVICES = process.env.EXCLUDE_DEVICES;

let bearerToken;
let previousChargerStatuses = {};

let previousFreeChargerCount = 0;
let initialRun = true;
function logWithTimestamp(message) {
    const timeDate = new Date(new Date().toLocaleString('en-US', { timeZone: config.timeZone }));
    const hours = String(timeDate.getHours()).padStart(2, '0');
    const minutes = String(timeDate.getMinutes()).padStart(2, '0');
    const timestamp = `${hours}:${minutes}`;
    console.log(`[${timestamp}] ${message}`);
}

async function refreshBearerToken() {
    logWithTimestamp("Attempting to refresh Zaptec bearer token...");
    const encodedCredentials = Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64');

    try {
        const response = await axios.post("https://api.zaptec.com/oauth/token",
            `grant_type=password&username=${encodeURIComponent(USERNAME)}&password=${encodeURIComponent(PASSWORD)}`, {
                headers: {
                    "accept": "application/json",
                    "content-type": "application/x-www-form-urlencoded",
                    "Authorization": `Basic ${encodedCredentials}`
                }
            }
        );

        bearerToken = response.data.access_token;
        logWithTimestamp("Successfully refreshed Zaptec bearer token.");
    } catch (error) {
        console.error("Failed to refresh Zaptec token:", safeZaptecError(error));
    }
}

async function checkChargerAvailability() {
    logWithTimestamp("Checking charger availability...");

        /* Operating modes
        0 = Unknown
        1 = Disconnected
        2 = Connected_Requesting
        3 = Connected_Charging
        5 = Connected_Finished
        */

    const statusIconsCircles = {
        1: "🟢", // charger free to use
        2: "🟠", // charger authorizing
        3: "🟡", // charger in use, charging
        5: "🔴" // charge complete
    };

    const statusIconsSlack = {
        1: ":z-free:",
        2: ":z-auth:",
        3: ":z-chrg:",
        5: ":z-full:"
    };

    const statusIconsEmoji = {
        1: "🔌", // charger free to use
        2: "🔐", // charger authorizing
        3: "🪫", // charger in use, charging
        5: "🔋" // charge complete
    };

    if (config.iconSet == 1)
        statusIcons = statusIconsCircles;
    else if (config.iconSet == 2)
        statusIcons = statusIconsEmoji;
    else 
        statusIcons = statusIconsSlack;

    let availableChargers = [];
    let completedChargers = [];
    let allChargerStatuses = "";
    let freeChargersCount = 0;
    let chargingStatusChanged = false;

    try {
        const response = await axios.get("https://api.zaptec.com/api/chargers", {
            headers: {
                "Authorization": `Bearer ${bearerToken}`,
                "accept": "text/plain"
            }
        });

        const chargers = response.data.Data;
        logWithTimestamp(`Found ${chargers.length} chargers.`);

        const excludedDevices = (EXCLUDE_DEVICES || '').split(',');
        for (let charger of chargers) {
            if (excludedDevices.includes(charger.Name)) {
                logWithTimestamp(`Ignoring ${charger.Name}.`);
                continue;
            }

            const chargerName = charger.Name.replace(` ${COMPANY_NAME}`, "");
            const previousStatus = previousChargerStatuses[charger.Id];

            allChargerStatuses += `${statusIcons[charger.OperatingMode]} `;

            if (charger.OperatingMode == 1) {
                freeChargersCount++;
            }

            if (previousStatus !== charger.OperatingMode) {
                if (charger.OperatingMode == 1) {
                    availableChargers.push(chargerName);
                } else if (charger.OperatingMode == 2) { 
                } else if (charger.OperatingMode == 5) {
                    completedChargers.push(chargerName);
                } else if (charger.OperatingMode == 3) {
                    chargingStatusChanged = true;
                }
                previousChargerStatuses[charger.Id] = charger.OperatingMode;
            }
        }

        if (chargingStatusChanged && previousFreeChargerCount > freeChargersCount) {
            let plural_s = freeChargersCount === 1 ? "" : "s";
            let icon = freeChargersCount === 0 ? "❌" : statusIcons[1];
            let summaryMessage = `${icon} ${freeChargersCount} charger${plural_s} available.`;
            console.log(summaryMessage + "\n\n" + allChargerStatuses);
            await notifySlack(summaryMessage + "\n\n" + allChargerStatuses).catch(err => console.error("Failed to send Slack notification:", err));
        }

        if (initialRun && config.silentStart) {
            logWithTimestamp("Initial run, notifications are silenced.");
        } else {
            if (availableChargers.length) {
                if (previousFreeChargerCount === 0) {
                    await notifySlack("!!! CHARGER AVAILABLE !!!").catch(err => console.error("Failed to send Slack notification:", err));
                }
                const verb = availableChargers.length === 1 ? "is" : "are";
                const message = `${statusIcons[1]} ${availableChargers.join(", ")} ${verb} available!` ;
                await notifySlack(message + "\n\n" + allChargerStatuses).catch(err => console.error("Failed to send Slack notification:", err));

            }

            if (completedChargers.length) {
                const verb = completedChargers.length === 1 ? "has" : "have";
                const message = `${statusIcons[5]} ${completedChargers.join(", ")} ${verb} stopped charging.`;
                await notifySlack(message + "\n" + allChargerStatuses).catch(err => console.error("Failed to send Slack notification:", err));
            }
        }
        initialRun = false;  // Reset the flag after the initial run

        previousFreeChargerCount = freeChargersCount;
    } catch (error) {
        console.error("Failed to fetch charger data:", safeZaptecError(error));
    }
}


const seenSessions = new Map();
let historyInitialized = false;
let historyInFlight = false;

async function getChargeHistory() {
    if (!config.showChargingdata || !bearerToken || historyInFlight) return;

    historyInFlight = true;
    try {
        const now = new Date();
        const days = config.chargeHistoryDays ?? 7;
        const sessions = await getArchivedSessions(axios, bearerToken, config.chargeHistoryScope, days, now);
        for (const [id, endTime] of seenSessions) {
            if (endTime < now.getTime() - days * DAY_MS) seenSessions.delete(id);
        }

        const excludedDevices = (EXCLUDE_DEVICES || '').split(',');
        const eligible = sessions.filter(session => !excludedDevices.includes(session.deviceName));
        const unseen = eligible.filter(session => !seenSessions.has(session.id));
        const toNotify = historyInitialized ? unseen.reverse() : config.silentStart ? [] : unseen.slice(0, 1);
        for (const session of toNotify) {
            await notifyPersonal(formatChargeSummary(session));
        }
        for (const session of eligible) {
            seenSessions.set(session.id, Date.parse(session.endDateTime));
        }
        historyInitialized = true;
    } catch (error) {
        console.error("Failed to fetch charge history:", safeZaptecError(error));
    } finally {
        historyInFlight = false;
    }
}

function formatChargeSummary(session) {
    const startDate = new Date(session.startDateTime);
    const endDate = new Date(session.endDateTime);
    const durationHours = (endDate - startDate) / 3600000;
    const minutes = Math.round(durationHours * 60);
    const format = new Intl.DateTimeFormat(undefined, {
        hour: '2-digit', minute: '2-digit', hour12: false, timeZone: config.timeZone
    });
    const charger = session.deviceName || session.chargerId || "Unknown";
    const chargerName = COMPANY_NAME ? charger.replace(` ${COMPANY_NAME}`, "") : charger;
    return [
        "Your charging session is complete:",
        `* *Duration:* ${Math.floor(minutes / 60)}h ${minutes % 60}m`,
        `* *Time:* ${format.format(startDate)} - ${format.format(endDate)}`,
        `* *Energy charged:* ${session.energy.toFixed(1)} kWh (avg ${(session.energy / durationHours).toFixed(2)} kW)`,
        `* *Charger:* ${chargerName}`
    ].join("\n");
}

async function notifyPersonal(message) {
    if (!SLACK_WEBHOOK_PRIVATE_URL) {
        await notifySlack(message);
    } else {
        try {
            await axios.post(SLACK_WEBHOOK_PRIVATE_URL, {
                text: message,
                icon_url: SLACKBOT_ICON,
                username: SLACKBOT_NAME
            });
            logWithTimestamp("Sent private Slack notification.");
        } catch (error) {
            console.error("Failed to send private Slack notification:", safeZaptecError(error));
        } 
    }
}

async function notifySlack(message) {
    const currentHour = new Date().getHours();
    const currentDay = new Date().toLocaleString('en-us', { weekday: 'long' });

    // Determine whether we should silence the notification
    const isWithinSilentHours = (config.startSilentHour < config.endSilentHour)
        ? (currentHour >= config.startSilentHour && currentHour < config.endSilentHour)
        : (currentHour >= config.startSilentHour || currentHour < config.endSilentHour);

    const isSilentDay = config.silentDays.includes(currentDay);

    if (isWithinSilentHours || isSilentDay) {
        logWithTimestamp("Skipped Slack notification due to current time or day restrictions.");
        return;
    }

    try {
        await axios.post(SLACK_WEBHOOK_URL, {
            text: message,
            icon_url: SLACKBOT_ICON,
            username: SLACKBOT_NAME
        });
        logWithTimestamp("Sent Slack notification:\n"+ message);
    } catch (error) {
        console.error("Failed to send Slack notification:", safeZaptecError(error));
    }
}


async function start() {
    await refreshBearerToken().catch(err => console.error("Initial token refresh failed:", err));
    await checkChargerAvailability().catch(err => console.error("Initial charger check failed:", err));
    await getChargeHistory().catch(err => console.error("Initial charge history fetch failed:", err)); 

    setInterval(async () => {
        await checkChargerAvailability().catch(err => console.error("Periodic charger check failed:", err));
    }, config.zaptecUpdateInterval);

    setInterval(async () => {
        await getChargeHistory().catch(err => console.error("Periodic charge history fetch failed:", err)); 
    }, config.zaptecUpdateInterval); 

    setInterval(async () => {
        await refreshBearerToken().catch(err => console.error("Periodic Zaptec token refresh failed:", err));
    }, config.zaptecTokenRefreshInterval);

    logWithTimestamp("Zaptec Slack Notifier is now running!");
}

if (require.main === module) start();

module.exports = {
    refreshBearerToken,
    checkChargerAvailability,
    getChargeHistory,
    start
};
//@Created By Pierre Gode
