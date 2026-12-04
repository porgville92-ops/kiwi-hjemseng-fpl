import http from 'node:http';

const LEAGUE_ID = 202061;
const BASE = 'https://fantasy.premierleague.com/api';
const PORT = process.env.PORT || 10000;

const isNumber = x => typeof x === 'number' && Number.isFinite(x);
const numberOrNull = x => isNumber(x) ? x : null;

async function getJSON(path) {
  let failure;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(BASE + path, {
        headers: { Accept: 'application/json', 'User-Agent': 'Kiwi-Hjemseng-FPL/2.0', 'Cache-Control': 'no-cache' },
        cache: 'no-store',
        signal: AbortSignal.timeout(20000)
      });
      if (!response.ok) throw new Error('FPL API ' + response.status + ': ' + path);
      return await response.json();
    } catch (error) {
      failure = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
  throw failure;
}

function send(res, code, payload) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(payload, null, 2));
}

async function buildReport() {
  const [bootstrap, league] = await Promise.all([
    getJSON('/bootstrap-static/'),
    getJSON('/leagues-classic/' + LEAGUE_ID + '/standings/')
  ]);

  const events = bootstrap.events || [];
  const event = events.find(x => x.is_current) || [...events].reverse().find(x => x.finished);
  if (!event) throw new Error('No current or recently finished gameweek');
  const gw = event.id;

  // Require live statistics. Treat missing players or picks as errors, never as zero scores.
  const live = await getJSON('/event/' + gw + '/live/');
  if (!Array.isArray(live.elements) || !live.elements.length) throw new Error('Missing live player scores');
  const livePoints = new Map(live.elements.map(x => [x.id, numberOrNull(x.stats?.total_points)]));
  const playerMap = new Map((bootstrap.elements || []).map(x => [x.id, x.web_name]));

  const rows = league.standings?.results || [];
  if (!rows.length) throw new Error('No managers in league response');

  const managers = await Promise.all(rows.map(async row => {
    const id = row.entry;
    const [p, h, e] = await Promise.allSettled([
      getJSON('/entry/' + id + '/event/' + gw + '/picks/'),
      getJSON('/entry/' + id + '/history/'),
      getJSON('/entry/' + id + '/')
    ]);
    if (p.status !== 'fulfilled' || !Array.isArray(p.value.picks) || p.value.picks.length !== 15) {
      throw new Error('Missing 15 picks for manager ' + id);
    }

    const picks = p.value;
    const history = h.status === 'fulfilled' ? h.value : null;
    const entry = e.status === 'fulfilled' ? e.value : null;
    const gh = history?.current?.find(x => x.event === gw) || null;

    const squad = picks.picks.map(x => ({
      id: x.element,
      name: playerMap.get(x.element) || 'Player ' + x.element,
      position: x.position,
      multiplier: x.multiplier,
      captain: !!x.is_captain,
      vice_captain: !!x.is_vice_captain,
      live_points: livePoints.get(x.element) ?? null
    }));
    if (squad.some(x => x.live_points === null)) {
      throw new Error('Missing live player points for manager ' + id);
    }

    const bench = squad.filter(x => x.position > 11);
    const captain = squad.find(x => x.captain);
    const vice = squad.find(x => x.vice_captain);
    const costs = [
      numberOrNull(picks.entry_history?.event_transfers_cost),
      numberOrNull(gh?.event_transfers_cost)
    ];
    const transferCost = costs.find(x => x !== null) ?? 0;
    const leaguePoints = numberOrNull(row.event_total);
    const picksRawPoints = numberOrNull(picks.entry_history?.points);
    const picksPoints = picksRawPoints;
    const historyRawPoints = numberOrNull(gh?.points);
    const historyPoints = historyRawPoints;
    // The FPL picks list can already reflect automatic substitutions before the
    // league, entry_history and bench totals are recalculated. The current XI
    // multipliers are therefore the best provisional tally when we can reconcile
    // the entire difference to players moving off the bench.
    const computedPoints = squad.reduce((sum, x) => sum + x.multiplier * x.live_points, 0);
    const computedBenchPoints = bench.reduce((sum, x) => sum + x.live_points, 0);
    const officialBench = numberOrNull(picks.entry_history?.points_on_bench)
      ?? numberOrNull(gh?.points_on_bench);
    const autosubs = Array.isArray(picks.automatic_subs) ? picks.automatic_subs : [];

    // Round points are before transfer penalties. League total includes any hits.
    const officialSourcesAgree = leaguePoints !== null &&
      picksPoints === leaguePoints && historyPoints === leaguePoints;
    const synchronized = officialSourcesAgree && leaguePoints === computedPoints;
    const pendingAutomaticSubs = !synchronized &&
      officialSourcesAgree && autosubs.length > 0 &&
      officialBench !== null &&
      computedPoints !== leaguePoints &&
      (computedPoints - leaguePoints) === (officialBench - computedBenchPoints);
    const scoreVerified = synchronized || pendingAutomaticSubs;
    const gwPoints = scoreVerified ? computedPoints : (leaguePoints ?? computedPoints);
    const projectedTotal = numberOrNull(row.total) === null || leaguePoints === null
      ? null : row.total + (gwPoints - leaguePoints);
    return {
      rank: row.rank, last_rank: row.last_rank,
      rank_change: row.last_rank && row.rank ? row.last_rank - row.rank : 0,
      entry_id: id, team_name: row.entry_name, manager_name: row.player_name,
      gw_points: gwPoints, net_gw_points: gwPoints - transferCost, total_points: row.total,
      projected_total_points: projectedTotal, provisional_auto_subs: pendingAutomaticSubs,
      points_basis: synchronized ? 'consistent_official_sources' : pendingAutomaticSubs ? 'projected_automatic_substitutions' : 'unverified',
      overall_rank: entry?.summary_overall_rank ?? null,
      league_gw_points: leaguePoints,
      picks_gw_points: picksPoints,
      computed_gw_points: computedPoints,
      history_gw_points: historyRawPoints,
      score_verified: scoreVerified,
      synchronized,
      transfers: numberOrNull(picks.entry_history?.event_transfers) ?? numberOrNull(gh?.event_transfers),
      transfer_cost: transferCost,
      official_bench_points: officialBench,
      computed_bench_points: computedBenchPoints,
      active_chip: picks.active_chip || null,
      captain: captain ? { name: captain.name, live_points: captain.live_points, multiplier: captain.multiplier } : null,
      vice_captain: vice ? { name: vice.name, live_points: vice.live_points } : null,
      automatic_subs: autosubs,
      starting_xi: squad.filter(x => x.position <= 11),
      bench
    };
  }));

  const provisionalRanking = [...managers].sort((a, b) =>
    (b.projected_total_points ?? -Infinity) - (a.projected_total_points ?? -Infinity) ||
    a.rank - b.rank);
  provisionalRanking.forEach((manager, index) => {
    manager.projected_rank = index > 0 &&
      manager.projected_total_points === provisionalRanking[index - 1].projected_total_points
        ? provisionalRanking[index - 1].projected_rank : index + 1;
  });

  const synchronizedManagers = managers.filter(x => x.synchronized).length;
  const verifiedManagers = managers.filter(x => x.score_verified).length;
  const allManagersSynchronized = managers.length > 0 && synchronizedManagers === managers.length;
  const allManagerScoresVerified = managers.length > 0 && verifiedManagers === managers.length;
  const scores = managers.map(x => x.gw_points).filter(isNumber).sort((a, b) => a - b);
  const mean = scores.reduce((sum, x) => sum + x, 0) / scores.length;
  const mid = Math.floor(scores.length / 2);
  const median = scores.length % 2 ? scores[mid] : (scores[mid - 1] + scores[mid]) / 2;
  const highest = [...managers].sort((a, b) => b.gw_points - a.gw_points)[0];
  const lowest = [...managers].sort((a, b) => a.gw_points - b.gw_points)[0];

  return {
    generated_at: new Date().toISOString(),
    data_source: 'FPL official API (direct)',
    league: { id: LEAGUE_ID, name: league.league?.name || 'Kiwi Hjemseng', number_of_managers: managers.length },
    gameweek: { id: gw, name: event.name, deadline_time: event.deadline_time, finished: !!event.finished, data_checked: !!event.data_checked, is_current: !!event.is_current },
    processing_status: {
      all_managers_synchronized: allManagersSynchronized,
      synchronized_managers: synchronizedManagers,
      score_verified_managers: verifiedManagers,
      total_managers: managers.length,
      safe_to_treat_as_final: !!event.finished && !!event.data_checked && allManagersSynchronized,
      ready_for_preliminary_recap: allManagerScoresVerified,
      provisional_autosub_managers: managers.filter(x => x.provisional_auto_subs).length,
      warning: !allManagerScoresVerified
        ? 'Unreconciled score differences; do not publish even a preliminary recap'
        : !allManagersSynchronized
          ? 'Automatic substitutions reconciled provisionally; league standings not yet fully updated'
          : (!event.finished || !event.data_checked)
            ? 'All manager scores agree, but FPL has not formally confirmed the gameweek'
            : null
    },
    gw_statistics: {
      average: Math.round(mean * 10) / 10, median,
      highest_score: { manager: highest.manager_name, team: highest.team_name, points: highest.gw_points },
      lowest_score: { manager: lowest.manager_name, team: lowest.team_name, points: lowest.gw_points }
    },
    standings: managers
  };
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://' + req.headers.host).pathname;
  if (path === '/health') return send(res, 200, { ok: true, league_id: LEAGUE_ID, time: new Date().toISOString() });
  if (path !== '/' && path !== '/league') return send(res, 404, { error: 'Not found' });
  try {
    send(res, 200, await buildReport());
  } catch (error) {
    console.error('FPL fetch failed:', error);
    send(res, 502, { ok: false, error: String(error.message || error), time: new Date().toISOString() });
  }
});

server.listen(PORT, '0.0.0.0', () => console.log('Listening on ' + PORT));
