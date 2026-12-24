/**
 * Reconstructs the actual running times of a train from sparse live-board records.
 *
 * Record semantics (TDX TrainLiveBoard sampled every 5 minutes):
 *   - train standing in a station: Update = sampling time, so arrival <= Update <= departure
 *   - train already departed:      Update = departure / passing time (accurate to the second)
 *   - Delay is relative to the scheduled arrival while standing, and to the scheduled
 *     departure after leaving.
 *
 * Pipeline, for a train with n distinct records on a route of m stations:
 *   1. expand the timetable into the full station route, including passed stations
 *   2. pick the most credible, physically feasible chain of records (weighted DP, O(n^2))
 *   3. rebuild arrival / departure at every station between the anchors (O(m))
 *
 * Works both as a browser global (ActualDriving) and as a CommonJS module.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.ActualDriving = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const SEA_LINE = ['談文', '大山', '後龍', '龍港', '白沙屯', '新埔', '通霄', '苑裡', '日南', '大甲', '臺中港', '清水', '沙鹿', '龍井', '大肚', '追分'];
    const MOUNTAIN_LINE = ['造橋', '豐富', '苗栗', '南勢', '銅鑼', '三義', '泰安', '后里', '豐原', '栗林', '潭子', '頭家厝', '松竹', '太原', '精武', '臺中', '五權', '大慶', '烏日', '新烏日', '成功'];
    const TRAIN_CLASS = {
        '區間': 'L', '區間快': 'F', '莒光': 'C', '柴聯自強': 'D', '自強': 'P', 'PP自強': 'P',
        '新自強': 'E', '普悠瑪': 'T', '太魯閣': 'T'
    };
    // Charter and tourist trains run with varying stock: the best fitting class is used.
    const CHARTER_CLASSES = ['C', 'D', 'P', 'E'];

    const MIN_DWELL = 0.5;          // minutes, shortest credible passenger stop
    const SAMPLE_INTERVAL = 5;      // minutes between two live-board samples
    const FAST_RATIO = 0.85;        // fastest credible run relative to the typical run
    const FAST_MARGIN = 0.8;        // absolute tolerance added to the fastest run
    const DEPARTURE_WINDOW = 1.6;   // Update - scheduled departure - Delay of a genuine departure
    const DEPARTURE_LAG = 0.9;      // median Update - scheduled departure of a punctual train
    const TYPICAL_DWELL = 1.2;      // median dwell of a late train at a station with records

    const baseName = name => name.split('_')[0];

    /** Decodes run_time_model.json into per-class lookup tables and the station graph. */
    function createModel(json) {
        const graph = new Map();
        const seg = {};
        json.classes.forEach(c => { seg[c.id] = new Map(); });
        json.edges.forEach(([a, b, minutes]) => {
            if (!graph.has(a)) graph.set(a, []);
            graph.get(a).push([b, minutes[0]]);
            json.classes.forEach((c, i) => seg[c.id].set(a + '>' + b, minutes[i]));
        });
        const penalty = {};
        json.classes.forEach(c => { penalty[c.id] = { start: c.start, stop: c.stop }; });
        return { graph, seg, penalty, recorded: new Set(json.recorded), pathCache: new Map() };
    }

    /** Dijkstra on the (small) station graph; results are memoised per station pair. */
    function findPath(model, from, to, via) {
        const key = `${from}>${to}>${via}`;
        if (model.pathCache.has(key)) return model.pathCache.get(key);
        const banned = new Set(via === '海線' ? MOUNTAIN_LINE : via === '山線' ? SEA_LINE : []);
        const dist = new Map([[from, 0]]);
        const prev = new Map();
        const open = new Set([from]);
        while (open.size > 0) {
            let cur = null;
            open.forEach(s => { if (cur === null || dist.get(s) < dist.get(cur)) cur = s; });
            open.delete(cur);
            if (cur === to) break;
            (model.graph.get(cur) || []).forEach(([next, w]) => {
                if (banned.has(next) && next !== to) return;
                const d = dist.get(cur) + w;
                if (!dist.has(next) || d < dist.get(next)) {
                    dist.set(next, d);
                    prev.set(next, cur);
                    open.add(next);
                }
            });
        }
        let path = null;
        if (dist.has(to)) {
            path = [to];
            while (path[0] !== from) path.unshift(prev.get(path[0]));
        } else if (via) {
            path = findPath(model, from, to, '');
        }
        model.pathCache.set(key, path);
        return path;
    }

    /** Collapses the [arrival, departure] point pairs of a timetable into stops. */
    function parseStops(points) {
        const stops = [];
        let i = 0;
        while (i < points.length) {
            const p = points[i];
            const hasDeparture = i + 1 < points.length && points[i + 1].x === p.x;
            stops.push({ x: p.x, arr: p.y, dep: hasDeparture ? points[i + 1].y : p.y, isSeam: p.isSeam });
            i += hasDeparture ? 2 : 1;
        }
        return stops;
    }

    /**
     * Builds the route: one node per station travelled through, with the typical run time
     * to the next node, plus prefix sums so that any travel time is an O(1) lookup.
     */
    function buildRoute(stops, cls, via, model) {
        const nodes = [];
        stops.forEach((s, k) => {
            if (k > 0) {
                const path = findPath(model, baseName(stops[k - 1].x), baseName(s.x), via);
                if (path) path.slice(1, -1).forEach(x => nodes.push({ x, isStop: false }));
            }
            nodes.push({ x: s.x, isStop: true, sArr: s.arr, sDep: s.dep, isSeam: s.isSeam });
        });
        const { start, stop } = model.penalty[cls];
        nodes.forEach((n, i) => {
            n.base = baseName(n.x);
            if (i === nodes.length - 1) return;
            const next = nodes[i + 1];
            let run = model.seg[cls].get(n.base + '>' + baseName(next.x));
            // Station pair missing from the graph: trust the timetable.
            if (run === undefined) run = Math.max(0.5, (next.sArr || 0) - (n.sDep || 0)) - start - stop;
            n.run = Math.max(0.3, run + (n.isStop ? start : 0) + (next.isStop ? stop : 0));
        });
        let run = 0;
        let dwell = 0;
        nodes.forEach(n => {
            n.runSum = run;
            n.dwellBefore = dwell;                      // dwell at stops strictly before this node
            n.minDwell = 0;
            if (n.isStop) {
                const planned = n.sDep - n.sArr;
                n.minDwell = model.recorded.has(n.base)
                    ? Math.max(TYPICAL_DWELL, 0.9 * Math.min(planned, 3))
                    : Math.max(MIN_DWELL, Math.min(planned, 1));
            }
            run += n.run || 0;
            dwell += n.minDwell;
        });
        // Scheduled time at passed stations: timetable interpolated by typical run time.
        let a = 0;
        for (let b = 1; b < nodes.length; b++) {
            if (!nodes[b].isStop) continue;
            const span = nodes[b].runSum - nodes[a].runSum;
            for (let m = a + 1; m < b; m++) {
                const f = span > 0 ? (nodes[m].runSum - nodes[a].runSum) / span : 0;
                nodes[m].sArr = nodes[m].sDep = nodes[a].sDep + f * (nodes[b].sArr - nodes[a].sDep);
            }
            a = b;
        }
        // Earliest feasible time: a passenger train never leaves a stop ahead of schedule.
        let t = nodes[0].sDep;
        nodes.forEach((n, i) => {
            n.earliest = t;
            if (n.isStop) t = Math.max(t, n.sDep);
            t += FAST_RATIO * (n.run || 0);
            if (i === 0) n.earliest = -Infinity;
        });
        return nodes;
    }

    /** Shifts a clock time by whole days so that it lands closest to the train's service window. */
    function unwrapTime(clock, start, end) {
        const outside = t => Math.max(0, start - 60 - t, t - end - 180);
        return [clock - 1440, clock, clock + 1440].reduce((a, b) => (outside(b) < outside(a) ? b : a), clock);
    }

    /** Normalises raw records: names, day offset, order, duplicates (kept as a repeat count). */
    function parseRecords(raw, codeToName, start, end) {
        const merged = new Map();
        raw.forEach(p => {
            const name = codeToName[p.StationID];
            const text = p.Update || p.Time;
            if (!name || !text) return;
            const [h, m, s] = text.split(':').map(Number);
            const t = unwrapTime(h * 60 + m + (s || 0) / 60, start, end);
            if (!Number.isFinite(t)) return;
            const key = name + '|' + t.toFixed(3);
            const delay = Number(p.Delay) || 0;
            const old = merged.get(key);
            if (old) {
                old.count++;
                old.delay = Math.max(old.delay, delay);
            } else {
                merged.set(key, { x: name, t, delay, count: 1 });
            }
        });
        return [...merged.values()].sort((a, b) => a.t - b.t);
    }

    /** Minutes by which a record contradicts its own delay field at a node (0 = consistent). */
    function delayMismatch(node, rec) {
        const slack = node.isStop ? 0 : 3;              // passing times are not published
        const late = rec.t - (node.sDep + rec.delay + DEPARTURE_WINDOW + slack);
        const early = rec.delay > 0 ? node.sArr + rec.delay - 0.7 - slack - rec.t : 0;
        return Math.max(0, late, early);
    }

    /**
     * Weighted longest feasible chain: selects the records that one physical train can have
     * produced, i.e. moving forward along the route, no faster than FAST_RATIO allows and
     * never ahead of the timetable. Records caused by other movements fall out of the chain.
     */
    function selectChain(nodes, records) {
        const byName = new Map();
        nodes.forEach((n, i) => {
            if (!byName.has(n.base)) byName.set(n.base, []);
            byName.get(n.base).push(i);
        });
        const states = [];
        records.forEach(rec => {
            (byName.get(rec.x) || []).forEach(i => {
                const n = nodes[i];
                if (rec.t < n.earliest - FAST_MARGIN) return;
                if (i === 0 && rec.t < n.sDep - 60) return;
                const weight = 1 - Math.min(0.7, delayMismatch(n, rec) / 12);
                states.push({ i, rec, weight, score: weight, prev: null });
            });
        });
        let best = null;
        states.forEach((s, k) => {
            const n = nodes[s.i];
            for (let j = k - 1; j >= 0; j--) {
                const p = states[j];
                if (p.rec === s.rec || p.i > s.i) continue;
                const elapsed = s.rec.t - p.rec.t;
                let cost = 0;
                if (p.i !== s.i) {
                    const pn = nodes[p.i];
                    const run = n.runSum - pn.runSum;
                    const dwell = n.dwellBefore - pn.dwellBefore - pn.minDwell;
                    if (elapsed < FAST_RATIO * run + dwell * 0.6 - FAST_MARGIN) continue;
                    // Unexplained waiting is possible but should lose against a smoother chain.
                    const planned = Math.max(run + dwell, n.sArr - pn.sDep);
                    cost = Math.min(1.5, Math.max(0, elapsed - planned - 3) / 30);
                } else if (!n.isStop) {
                    cost = Math.min(0.9, Math.max(0, elapsed - SAMPLE_INTERVAL - 1) / 10);
                }
                const score = p.score + s.weight - cost;
                if (score > s.score) {
                    s.score = score;
                    s.prev = p;
                }
            }
            if (!best || s.score > best.score) best = s;
        });
        const chain = [];
        for (let s = best; s; s = s.prev) chain.unshift(s);
        return chain;
    }

    /** Groups the chain per station and derives what is known about arrival and departure. */
    function buildAnchors(nodes, chain) {
        const anchors = [];
        chain.forEach(({ i, rec }) => {
            const last = anchors[anchors.length - 1];
            if (last && last.i === i) last.recs.push(rec);
            else anchors.push({ i, recs: [rec] });
        });
        anchors.forEach((a, k) => {
            const n = nodes[a.i];
            const first = a.recs[0];
            const last = a.recs[a.recs.length - 1];
            a.first = first.t;
            a.last = last.t;
            const lateness = last.t - n.sDep - last.delay;
            // A standing train refreshes Update at every sample, so a repeated value means it left.
            a.departed = !n.isStop
                ? a.recs.length === 1 || last.count > 1
                : last.t >= n.sDep - 0.3 && (last.count > 1 || (lateness > -0.3 && lateness < DEPARTURE_WINDOW));
            // Arrival from the delay field: only informative while standing and when late.
            a.reported = null;
            if (n.isStop && a.i > 0 && first.delay >= 1 && (a.recs.length > 1 || !a.departed || k === anchors.length - 1)) {
                const arr = n.sArr + first.delay;
                if (arr <= first.t + 0.1) a.reported = arr;
            }
        });
        return anchors;
    }

    /** Free run from node p (left at time dep) to node q; waits for scheduled departures. */
    function simulate(nodes, p, q, dep) {
        const out = [];
        let t = dep;
        for (let i = p + 1; i <= q; i++) {
            t += nodes[i - 1].run;
            const arr = t;
            if (i < q && nodes[i].isStop) t = Math.max(arr + nodes[i].minDwell, nodes[i].sDep + DEPARTURE_LAG);
            out.push({ i, arr, dep: t });
        }
        return out;
    }

    /** Linear squeeze used when the free run would arrive later than observed. */
    function squeeze(nodes, plan, dep, target) {
        const free = plan[plan.length - 1].arr;
        // Give up waiting for the timetable first, then shorten the runs themselves.
        const q = plan[plan.length - 1].i;
        const p = plan[0].i - 1;
        const run = nodes[q].runSum - nodes[p].runSum;
        const dwell = nodes[q].dwellBefore - nodes[p].dwellBefore - nodes[p].minDwell;
        const keep = Math.max(0, Math.min(1, (target - dep) / (run + dwell)));
        const wait = Math.max(0, free - dep - run - dwell);
        const spare = Math.max(0, target - dep - run - dwell);
        const share = wait > 0 ? Math.min(1, spare / wait) : 0;
        let t = dep;
        plan.forEach(s => {
            const planned = s.dep - s.arr;
            t += nodes[s.i - 1].run * keep;
            s.arr = t;
            if (s.i < q && nodes[s.i].isStop) {
                t += nodes[s.i].minDwell * keep + Math.max(0, planned - nodes[s.i].minDwell) * share;
            }
            s.dep = t;
        });
    }

    /**
     * Adds `extra` minutes to a free run in proportion to the run times. A stop at a recorded
     * station longer than one sampling interval always leaves a record, so without one the
     * waiting place is unknown and no stop is invented (guessing it from crossing trains was
     * tested on observed holds and barely beat chance: 38% against 31%).
     */
    function addDelay(nodes, plan, extra) {
        const last = plan[plan.length - 1];
        const from = nodes[plan[0].i - 1].runSum;
        const run = nodes[last.i].runSum - from;
        plan.forEach(s => {
            s.arr += extra * (nodes[s.i].runSum - from) / run;
            s.dep += extra * (nodes[s.i].runSum - from) / run;
        });
    }

    /**
     * A disrupted train whose last record stays frozen long after it should have passed several
     * recorded stations did not continue. Requires a delay, since a feed outage freezes
     * punctual trains as well.
     */
    function isTerminated(nodes, anchor, rest, model) {
        const last = anchor.recs[anchor.recs.length - 1];
        const ahead = rest.filter(s => model.recorded.has(nodes[s.i].base)).length;
        const frozen = (last.count - 1) * SAMPLE_INTERVAL;
        const remaining = rest[rest.length - 1].arr - anchor.last;
        return anchor.i > 0 && last.delay >= 10 && ahead >= 3 && frozen >= remaining + 60;
    }

    /**
     * Rebuilds one train.
     * @returns {{points: Array, visits: Array, dropped: number, terminated: boolean}|null}
     *          null when no record is usable
     */
    function reconstruct(train, rawRecords, codeToName, model) {
        const stops = parseStops(train.data);
        if (stops.length < 2 || !rawRecords) return null;
        const records = parseRecords(rawRecords, codeToName, stops[0].dep, stops[stops.length - 1].arr);
        const known = TRAIN_CLASS[train.train];
        let nodes = null;
        let chain = [];
        (known ? [known] : CHARTER_CLASSES).forEach(cls => {
            const route = buildRoute(stops, cls, train.info && train.info.via, model);
            const candidate = selectChain(route, records);
            const score = c => (c.length > 0 ? c[c.length - 1].score : 0);
            if (!nodes || score(candidate) > score(chain)) {
                nodes = route;
                chain = candidate;
            }
        });
        if (chain.length === 0) return null;
        const anchors = buildAnchors(nodes, chain);
        const end = nodes.length - 1;
        const visits = nodes.map(() => null);
        const store = plan => plan.forEach(s => { visits[s.i] = { arr: s.arr, dep: s.dep }; });

        // Departure from the first anchor's upstream: late trains are assumed to start late.
        let pos = 0;
        let dep;
        const first = anchors[0];
        if (first.i === 0) {
            dep = first.departed ? first.last : Math.max(first.last, nodes[0].sDep + DEPARTURE_LAG);
            const next = anchors[1];
            if (!first.departed && next) {
                const free = simulate(nodes, 0, next.i, dep);
                dep += Math.max(0, (next.reported || next.first) - free[free.length - 1].arr);
            }
        } else {
            dep = nodes[0].sDep + DEPARTURE_LAG;
            const free = simulate(nodes, 0, first.i, dep);
            dep += Math.max(0, (first.reported || first.first) - free[free.length - 1].arr);
        }
        visits[0] = { arr: Math.min(dep, nodes[0].sArr), dep };

        anchors.forEach((a, k) => {
            if (a.i === 0) return;
            const n = nodes[a.i];
            const plan = simulate(nodes, pos, a.i, dep);
            const target = plan[plan.length - 1];
            // Latest credible arrival: first sighting, or the reported arrival (minute resolution).
            const standing = a.last - a.first > 0.05;
            let arrival;
            if (n.isStop) {
                // Only a departure was seen: shorten the dwell before speeding up the run.
                arrival = Math.min(target.arr, a.first - (a.departed && !standing ? MIN_DWELL : 0));
                if (a.reported !== null) arrival = Math.min(Math.max(target.arr, a.reported), a.reported + 1, a.first);
            } else {
                arrival = standing ? Math.min(target.arr, a.first) : a.first;
            }
            if (arrival < target.arr - 1e-6) {
                squeeze(nodes, plan, dep, arrival);
            } else if (arrival > target.arr + 1e-6) {
                addDelay(nodes, plan, arrival - target.arr);
            }
            store(plan);
            const visit = visits[a.i];

            let leave = Math.max(a.last, visit.arr);
            if (n.isStop && a.i < end) {
                // Not seen leaving: it left between the last sighting and the next anchor.
                if (!a.departed) leave = Math.max(leave, n.sDep + DEPARTURE_LAG, visit.arr + n.minDwell);
                const next = anchors[k + 1];
                if (next && !a.departed) {
                    const free = simulate(nodes, a.i, next.i, leave);
                    const goal = next.reported || next.first;
                    const gap = goal - free[free.length - 1].arr;
                    // Leave earlier if needed, but never ahead of the timetable.
                    if (gap < 0) leave = Math.max(a.last, Math.min(leave, n.sDep), leave + gap);
                    else if (gap <= SAMPLE_INTERVAL) leave += gap;
                }
            } else if (!n.isStop && standing && !a.departed && anchors[k + 1]) {
                const next = anchors[k + 1];
                const free = simulate(nodes, a.i, next.i, leave);
                const gap = (next.reported || next.first) - free[free.length - 1].arr;
                leave += Math.max(0, Math.min(SAMPLE_INTERVAL, gap));
            } else if (a.i === end) {
                leave = visit.arr;
            }
            visit.dep = leave;
            visit.held = !n.isStop && leave - visit.arr > 0.8;
            visit.seen = true;
            pos = a.i;
            dep = leave;
        });
        const terminated = pos < end && isTerminated(nodes, anchors[anchors.length - 1], simulate(nodes, pos, end, dep), model);
        if (pos < end && !terminated) store(simulate(nodes, pos, end, dep));

        // Emit timetable stops, plus passed stations that carry a record.
        const points = [];
        let clock = -Infinity;
        nodes.forEach((n, i) => {
            const v = visits[i];
            if (!v || !(n.isStop || v.seen)) return;
            const arr = Math.max(clock, v.arr);
            const leave = Math.max(arr, v.dep);
            clock = leave;
            const p1 = { x: n.x, y: arr };
            const p2 = { x: n.x, y: leave };
            if (n.isSeam) p1.isSeam = true;
            if (!n.isStop) p1.isVirtual = p2.isVirtual = true;
            points.push(p1, p2);
        });
        return { points, visits, nodes, chain, anchors, records, dropped: records.length - chain.length, terminated };
    }

    return { createModel, reconstruct, buildRoute, parseStops, findPath };
});
