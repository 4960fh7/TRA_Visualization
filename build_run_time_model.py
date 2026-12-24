"""Build run_time_model.json, the station-to-station run times used by actual_driving.js.

The run time between two stations is nearly constant for a given train class, so it can be
learned from the archived live-board records. For every class the model is

    t(i -> k) = sum(segment run times) + start * (#departures) + stop * (#arrivals)

and is fitted with an L1 loss (iteratively reweighted least squares) on the median observed
time of every station pair, using the timetable of local trains as a weak prior.

With S samples, K distinct station pairs and E directed segments the cost is O(S) for the
aggregation plus O(K * E^2) per IRLS iteration; memory is O(S + K * E).

Usage (requires numpy, about one minute for 200 days):
    git clone --depth 1 https://github.com/4960fh7/TDX_Fetch.git ../TDX_Fetch
    python build_run_time_model.py --records ../TDX_Fetch
"""
from __future__ import annotations

import argparse
import heapq
import json
import re
from collections import Counter, defaultdict
from functools import lru_cache
from multiprocessing import Pool
from pathlib import Path
from typing import NamedTuple, Optional

import numpy as np

ROOT = Path(__file__).resolve().parent
CLASS_IDS = 'LFCDPET'
TRAIN_CLASS = {
    '區間': 'L', '區間快': 'F', '莒光': 'C', '柴聯自強': 'D', '自強': 'P', 'PP自強': 'P',
    '新自強': 'E', '普悠瑪': 'T', '太魯閣': 'T',
}
BRANCHES = [
    ['基隆', '三坑', '八堵'],
    ['六家', '竹中', '新莊', '千甲', '北新竹'],
    ['內灣', '富貴', '合興', '九讚頭', '橫山', '竹東', '榮華', '上員', '竹中'],
    ['車埕', '水里', '集集', '龍泉', '濁水', '源泉', '二水'],
    ['沙崙', '長榮大學', '中洲'],
    ['蘇澳', '蘇澳新'],
    ['菁桐', '平溪', '嶺腳', '望古', '十分', '大華', '三貂嶺'],
    ['八斗子', '海科館', '瑞芳'],
]
MIN_RECORDS_PER_DAY = 5     # a station with fewer records is treated as not recorded
MIN_SAMPLES = 5             # station pairs observed less often are ignored
IRLS_ITERATIONS = 25

Edge = tuple[str, str]
# (class, stations passed, (starts from a stop, stop flags in between), 'P'ass or 'A'rrival)
SampleKey = tuple[str, tuple[str, ...], tuple[bool, tuple[bool, ...]], str]


class Stop(NamedTuple):
    """A timetable stop; times are minutes after midnight of the service day."""

    name: str
    arr: float
    dep: float


def read_json(path: Path) -> object:
    """Load a UTF-8 JSON file."""
    return json.loads(path.read_text(encoding='utf-8'))


@lru_cache(maxsize=None)
def station_graph() -> tuple[dict[str, dict[str, float]], frozenset[str], frozenset[str]]:
    """Return the station graph and the stations exclusive to the sea / mountain line."""
    source = (ROOT / 'main.js').read_text(encoding='utf-8')

    def table(name: str) -> dict[str, float]:
        match = re.search(rf'const {name} = (\{{.*?\}});', source)
        if match is None:
            raise ValueError(f'{name} not found in main.js')
        return json.loads(match.group(1).replace("'", '"'))

    graph: dict[str, dict[str, float]] = defaultdict(dict)

    def connect(a: str, b: str, distance: float) -> None:
        graph[a].setdefault(b, max(abs(distance), 5))
        graph[b].setdefault(a, max(abs(distance), 5))

    lines = []
    for name in ('mountStationDistances', 'seaStationDistances'):
        line = {k: v for k, v in table(name).items() if '_' not in k}
        lines.append(line)
        names = list(line)
        for a, b in zip(names, names[1:]):
            connect(a, b, line[b] - line[a])
    distances = table('allStationDistances')
    for branch in BRANCHES:
        for a, b in zip(branch, branch[1:]):
            connect(a, b, distances[a] - distances[b])
    connect('暖暖', '八堵', 25)
    connect('追分', '成功', 45)
    mountain, sea = (set(line) for line in lines)
    return dict(graph), frozenset(sea - mountain), frozenset(mountain - sea)


@lru_cache(maxsize=None)
def find_path(start: str, goal: str, via: str) -> Optional[tuple[str, ...]]:
    """Shortest station path (Dijkstra), honouring the mountain / sea line choice."""
    graph, sea_only, mountain_only = station_graph()
    banned = {'山線': sea_only, '海線': mountain_only}.get(via, frozenset())
    queue: list[tuple[float, str, tuple[str, ...]]] = [(0.0, start, (start,))]
    seen: set[str] = set()
    while queue:
        cost, node, path = heapq.heappop(queue)
        if node == goal:
            return path
        if node in seen:
            continue
        seen.add(node)
        for nxt, weight in graph.get(node, {}).items():
            if nxt not in seen and (nxt not in banned or nxt == goal):
                heapq.heappush(queue, (cost + weight, nxt, path + (nxt,)))
    return find_path(start, goal, '') if via else None


def parse_stops(points: list[dict]) -> list[Stop]:
    """Collapse the arrival / departure point pairs of a timetable into stops."""
    times: list[float] = []
    offset = 0
    for i, point in enumerate(points):
        if i and point['y'] < points[i - 1]['y'] - 720:
            offset += 1440
        times.append(point['y'] + offset)
    stops = []
    i = 0
    while i < len(points):
        paired = i + 1 < len(points) and points[i + 1]['x'] == points[i]['x']
        stops.append(Stop(points[i]['x'].split('_')[0], times[i], times[i + paired]))
        i += 1 + paired
    return stops


def build_route(stops: list[Stop], via: str) -> Optional[list[tuple[str, int]]]:
    """List (station, stop index or -1 when passed) from origin to destination."""
    route = [(stops[0].name, 0)]
    for k in range(1, len(stops)):
        path = find_path(stops[k - 1].name, stops[k].name, via)
        if path is None:
            return None
        route += [(name, -1) for name in path[1:-1]] + [(stops[k].name, k)]
    return route


def parse_clock(text: str) -> float:
    """Convert HH:MM:SS to minutes."""
    hours, minutes, seconds = text.split(':')
    return int(hours) * 60 + int(minutes) + int(seconds) / 60


def group_records(route: list[tuple[str, int]], records: list[tuple[str, float, int]],
                  start: float, end: float) -> Optional[list[tuple[int, list[tuple[float, int]]]]]:
    """Group records by route position; None when they do not move forward consistently."""
    index = {name: i for i, (name, _) in enumerate(route)}
    groups: list[tuple[int, list[tuple[float, int]]]] = []
    usable = {(t, name, delay) for name, t, delay in records
              if name in index and start - 2 <= t <= end + 180}
    for t, name, delay in sorted(usable):
        i = index[name]
        if groups and groups[-1][0] == i:
            groups[-1][1].append((t, delay))
        elif groups and i < groups[-1][0]:
            return None
        else:
            groups.append((i, [(t, delay)]))
    return groups


def extract_samples(cls: str, stops: list[Stop], route: list[tuple[str, int]],
                    groups: list[tuple[int, list[tuple[float, int]]]],
                    out: dict[SampleKey, list[float]]) -> None:
    """Append the run times between consecutive recorded stations of one train."""
    for (i, left), (k, right) in zip(groups, groups[1:]):
        stop_i, stop_k = route[i][1], route[k][1]
        departure, delay = left[-1]
        late = departure - stops[stop_i].dep if stop_i >= 0 else 0.0
        if stop_i < 0 and len(left) > 1:
            continue                                    # held at a passed station
        if stop_i >= 0 and not -0.2 <= late - delay < 1.6:
            continue                                    # not a genuine departure time
        between = [route[m][1] for m in range(i + 1, k) if route[m][1] >= 0]
        if between and (stop_i < 0 or late < 0.8):
            continue                                    # may have waited for the timetable
        dwell = sum(max(0.5, stops[m].dep - stops[m].arr) for m in between)
        names = tuple(name for name, _ in route[i:k + 1])
        flags = (stop_i >= 0, tuple(route[m][1] >= 0 for m in range(i + 1, k)))
        time, next_delay = right[0]
        if stop_k < 0 and len(right) == 1:
            out[cls, names, flags, 'P'].append(time - departure - dwell)
        elif stop_k >= 0 and next_delay >= 1 and (
                len(right) > 1 or time < stops[stop_k].dep + next_delay - 0.2):
            # Standing train: arrival = scheduled arrival + delay (floored to the minute).
            arrival = stops[stop_k].arr + next_delay + 0.5
            if departure < arrival <= time + 0.5:
                out[cls, names, flags, 'A'].append(min(arrival, time) - departure - dwell)


def process_day(paths: tuple[Path, Path]) -> tuple[
        dict[SampleKey, list[float]], dict[Edge, list[float]], Counter[str]]:
    """Collect run-time samples, scheduled local run times and record counts of one day."""
    timetable_path, record_path = paths
    names = {s['stationCode']: s['stationName'].replace('台', '臺')
             for s in read_json(ROOT / 'stations.json')}
    timetable = {str(t['number']): t for t in read_json(timetable_path)}
    samples: dict[SampleKey, list[float]] = defaultdict(list)
    scheduled: dict[Edge, list[float]] = defaultdict(list)
    counts: Counter[str] = Counter()
    for entry in read_json(record_path):
        train = timetable.get(entry['No'])
        if train is None:
            continue
        stops = parse_stops(train['data'])
        route = build_route(stops, train['info'].get('via', ''))
        if route is None or len({name for name, _ in route}) < len(route):
            continue
        start, end = stops[0].dep, stops[-1].arr
        records = []
        for p in entry['data']:
            name = names.get(p['StationID'])
            if not name or not p['Update']:
                continue
            clock = parse_clock(p['Update'])
            time = min((clock - 1440, clock, clock + 1440),
                       key=lambda t: max(0, start - 60 - t, t - end - 180))
            records.append((name, time, p['Delay'] or 0))
            counts[name] += 1
        if train['train'] == '區間':
            for (a, i), (b, j) in zip(route, route[1:]):
                if i >= 0 and j >= 0:
                    scheduled[a, b].append(stops[j].arr - stops[i].dep)
        cls = TRAIN_CLASS.get(train['train'])           # charter trains have no fixed class
        groups = group_records(route, records, start, end) if cls else None
        if cls and groups:
            extract_samples(cls, stops, route, groups, samples)
    return dict(samples), dict(scheduled), counts


def fit_class(cls: str, samples: dict[SampleKey, list[float]],
              prior: dict[Edge, float]) -> tuple[dict[Edge, float], float, float]:
    """Fit segment run times and start / stop penalties of one train class."""
    edges = sorted(prior)
    column = {edge: i for i, edge in enumerate(edges)}
    n = len(edges)
    keys = [k for k, v in samples.items() if k[0] == cls and len(v) >= MIN_SAMPLES]
    design = np.zeros((len(keys), n + 2))
    target = np.zeros(len(keys))
    weight = np.zeros(len(keys))
    for r, key in enumerate(keys):
        _, names, (from_stop, between), kind = key
        for edge in zip(names, names[1:]):
            design[r, column[edge]] += 1
        design[r, n] = from_stop + sum(between)
        design[r, n + 1] = (kind == 'A') + sum(between)
        target[r] = np.median(samples[key])
        weight[r] = np.sqrt(min(len(samples[key]), 400)) * (1.0 if kind == 'P' else 0.7)
    base = np.array([prior[e] for e in edges])
    used = design[:, :n].any(axis=0)
    # Local trains stop everywhere, so their penalties are not identifiable: keep them near 0.
    penalty_prior, penalty_weight = (0.0, 30.0) if cls == 'L' else (0.6, 2.0)
    penalty_rows = np.zeros((2, n + 2))
    penalty_rows[0, n] = penalty_rows[1, n + 1] = penalty_weight
    prior_rows = 0.8 * np.eye(n + 2)[:n]
    scale, current = 1.0, weight.copy()
    solution = np.zeros(n + 2)
    for _ in range(IRLS_ITERATIONS):
        a = np.vstack([design * current[:, None], prior_rows, penalty_rows])
        b = np.concatenate([target * current, 0.8 * scale * base,
                            [penalty_prior * penalty_weight] * 2])
        solution = np.linalg.lstsq(a, b, rcond=None)[0]
        residual = np.abs(design @ solution - target)
        current = weight / np.sqrt(np.maximum(residual, 0.1))   # L1 reweighting
        if used.any():
            scale = float(np.median(solution[:n][used] / base[used]))
    print(f'class {cls}: {len(keys)} station pairs, median |residual| '
          f'{np.median(residual):.2f} min, 90% {np.percentile(residual, 90):.2f} min')
    return ({e: max(0.3, float(solution[column[e]])) for e in edges},
            float(solution[n]), float(solution[n + 1]))


def main() -> None:
    """Command-line entry point."""
    parser = argparse.ArgumentParser(description=(__doc__ or '').splitlines()[0])
    parser.add_argument('--records', type=Path, required=True,
                        help='folder with merged_train_data_MMDD.json')
    parser.add_argument('--year', default='2026', help='year of the record files')
    parser.add_argument('--exclude', nargs='*', default=[], help='MMDD days kept for validation')
    parser.add_argument('--output', type=Path, default=ROOT / 'run_time_model.json')
    parser.add_argument('--workers', type=int, default=6)
    args = parser.parse_args()

    jobs = []
    for record_path in sorted(args.records.glob('merged_train_data_*.json')):
        day = record_path.stem[-4:]
        timetable_path = ROOT / 'data_new' / f'{args.year}{day}.json'
        if day not in args.exclude and timetable_path.exists():
            jobs.append((timetable_path, record_path))
    if not jobs:
        parser.error('no day with both a timetable and records was found')

    samples: dict[SampleKey, list[float]] = defaultdict(list)
    scheduled: dict[Edge, list[float]] = defaultdict(list)
    counts: Counter[str] = Counter()
    with Pool(args.workers) as pool:
        for day_samples, day_scheduled, day_counts in pool.imap_unordered(process_day, jobs, 4):
            for key, values in day_samples.items():
                samples[key] += values
            for edge, values in day_scheduled.items():
                scheduled[edge] += values
            counts.update(day_counts)
    print(f'{len(jobs)} days, {sum(map(len, samples.values()))} run-time samples')

    graph, _, _ = station_graph()
    prior = {(a, b): max(0.6, float(np.median(scheduled[a, b])) if (a, b) in scheduled
                         else distance / 22 + 1)
             for a, links in graph.items() for b, distance in links.items()}
    fitted = {cls: fit_class(cls, samples, prior) for cls in CLASS_IDS}
    model = {
        'classes': [{'id': c, 'start': round(fitted[c][1], 2), 'stop': round(fitted[c][2], 2)}
                    for c in CLASS_IDS],
        'recorded': sorted(s for s, n in counts.items() if n >= MIN_RECORDS_PER_DAY * len(jobs)),
        'edges': [[a, b, [round(fitted[c][0][a, b], 2) for c in CLASS_IDS]]
                  for a, b in sorted(prior)],
    }
    args.output.write_text(json.dumps(model, ensure_ascii=False, separators=(',', ':')),
                           encoding='utf-8')
    print(f'wrote {args.output} ({len(model["edges"])} segments, '
          f'{len(model["recorded"])} recorded stations)')


if __name__ == '__main__':
    main()
