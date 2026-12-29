import { readDailyUsage } from './cloudflare.js';

const day = 86400000;
const limit = 900_000_000_000;
const maxAge = 60000;

function periodTime(value) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) throw new Error();
    const time = Date.parse(value);
    if (new Date(time).toISOString() !== value.replace('Z', '.000Z')) throw new Error();
    return time;
}

function loadBudget(env, kv) {
    const start = periodTime(env.TURN_PERIOD_START);
    const end = periodTime(env.TURN_PERIOD_END);
    const other = Number(env.TURN_OTHER_REALTIME_BYTES);
    if (end - start < 28 * day || end - start > 31 * day
        || !/^\d+$/.test(env.TURN_OTHER_REALTIME_BYTES) || !Number.isSafeInteger(other)) {
        throw new Error();
    }

    const previous = kv.get('budget');
    if (!previous || start >= previous.end) return { start, end, other, daily: [] };
    if (start !== previous.start || end !== previous.end) throw new Error();
    return { ...previous, other: Math.max(previous.other, other) };
}

function hasRoom(budget, now) {
    return budget.start < now && now < budget.end
        && budget.daily.reduce((total, bytes) => total + bytes, budget.other) < limit;
}

async function measure(env, budget, until) {
    const windows = [];
    for (let start = budget.start; start < until; start += day) {
        windows.push({ start, end: Math.min(start + day, until) });
    }

    const batches = [];
    for (let index = 0; index < windows.length; index += 8) {
        batches.push(readDailyUsage(env, windows.slice(index, index + 8)));
    }
    return (await Promise.all(batches)).flat();
}

export class TurnBudget {
    constructor(env, kv) {
        this.env = env;
        this.kv = kv;
        this.checkedAt = 0;
    }

    async allowsIssue() {
        const now = Date.now();
        if (!this.refreshing && now - this.checkedAt >= maxAge) {
            this.refreshing = this.refresh(now).finally(() => { this.refreshing = null; });
        }
        await this.refreshing;
        return this.isCurrent();
    }

    isCurrent() {
        const now = Date.now();
        return this.checkedAt > 0 && now >= this.checkedAt && now - this.checkedAt < maxAge
            && hasRoom(this.kv.get('budget'), now);
    }

    async refresh(now) {
        this.checkedAt = 0;
        const budget = loadBudget(this.env, this.kv);
        const until = Math.floor(now / 1000) * 1000;
        if (until <= budget.start || now >= budget.end) return;

        this.kv.put('budget', budget);
        if (!hasRoom(budget, now)) return;

        const usage = await measure(this.env, budget, until);
        if (usage.length < budget.daily.length) throw new Error();

        let missing = false;
        usage.forEach((bytes, index) => {
            const previous = budget.daily[index] ?? 0;
            if (bytes === 0 && previous > 0) missing = true;
            budget.daily[index] = Math.max(previous, bytes);
        });
        this.kv.put('budget', budget);
        if (!missing) this.checkedAt = until;
    }
}
