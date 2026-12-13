function localKruskalMst(nodeIds, edges, blockedSet) {
  const activeSet = new Set(nodeIds);
  const usable = edges
    .filter((e) => !blockedSet.has(e.id) && activeSet.has(e.u) && activeSet.has(e.v))
    .sort((a, b) => Number(a.weight) - Number(b.weight) || String(a.id).localeCompare(String(b.id)));

  const parent = {};
  nodeIds.forEach((id) => (parent[id] = id));
  const find = (x) => {
    let root = x;
    while (parent[root] !== root) root = parent[root];
    while (parent[x] !== root) {
      const nxt = parent[x];
      parent[x] = root;
      x = nxt;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return false;
    parent[rb] = ra;
    return true;
  };

  const mstEdges = [];
  let totalCost = 0;
  for (const e of usable) {
    if (union(e.u, e.v)) {
      mstEdges.push(e.id);
      totalCost += Number(e.weight) || 0;
    }
  }

  return {
    mst_edges: mstEdges,
    total_cost: Number(totalCost.toFixed(2))
  };
}

function computeLocalEvaluation(graph, payload) {
  const nodes = graph.nodes || [];
  const edges = graph.edges || [];
  const nodeById = Object.fromEntries(nodes.map((n) => [n.id, n]));

  const mandatoryIds = nodes
    .filter((n) => n.type === 'indoor_hub' || n.type === 'green_hub')
    .map((n) => n.id);

  const activatedSet = new Set(
    (payload.activated_parks || []).filter(
      (pid) => nodeById[pid] && nodeById[pid].type === 'candidate_park'
    )
  );
  const activeIds = [...mandatoryIds, ...[...activatedSet].sort()];
  const activeSet = new Set(activeIds);

  const blockedSet = new Set(payload.blocked_edges || []);
  const spikeSet = new Set(payload.heat_spike_edges || []);
  const multiplier = 1.5;

  const effectiveEdges = edges.map((e) => {
    let w = Number(e.weight) || 0;
    if (spikeSet.has(e.id) && w > 0) {
      w = Number((w * multiplier).toFixed(2));
    }
    return { ...e, weight: w };
  });
  const edgeById = Object.fromEntries(effectiveEdges.map((e) => [e.id, e]));

  const parkCost = [...activatedSet].reduce(
    (sum, pid) => sum + (Number(nodeById[pid].build_cost) || 0),
    0
  );

  // Union-Find for player selected edges
  const parent = {};
  activeIds.forEach((id) => (parent[id] = id));
  const find = (x) => {
    let root = x;
    while (parent[root] !== root) root = parent[root];
    while (parent[x] !== root) {
      const nxt = parent[x];
      parent[x] = root;
      x = nxt;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return false;
    parent[rb] = ra;
    return true;
  };

  let edgeCost = 0;
  const redundantCycleEdges = [];
  const seenSelected = new Set();

  for (const eid of payload.selected_edges || []) {
    if (seenSelected.has(eid) || blockedSet.has(eid) || !edgeById[eid]) continue;
    seenSelected.add(eid);
    const e = edgeById[eid];
    if (!activeSet.has(e.u) || !activeSet.has(e.v)) continue;
    edgeCost += e.weight;
    if (!union(e.u, e.v)) {
      redundantCycleEdges.push(eid);
    }
  }

  const totalCost = Number((edgeCost + parkCost).toFixed(2));

  const compCounts = {};
  for (const hid of mandatoryIds) {
    const root = find(hid);
    compCounts[root] = (compCounts[root] || 0) + 1;
  }
  const connectedHubs = Math.max(0, ...Object.values(compCounts));
  const totalMandatory = mandatoryIds.length;
  const isFullyConnected = totalMandatory > 0 && connectedHubs === totalMandatory;

  const optimalRes = localKruskalMst(activeIds, effectiveEdges, blockedSet);
  const optimalCost = optimalRes.total_cost;

  const budgetLimit =
    payload.budget_limit !== null && payload.budget_limit !== undefined
      ? Number(payload.budget_limit)
      : graph.budget_limit ?? null;

  let efficiencyScore = 0;
  if (isFullyConnected && totalCost > 0) {
    efficiencyScore = Math.min(100, (optimalCost / totalCost) * 100);
  } else if (isFullyConnected && totalCost === 0 && optimalCost === 0) {
    efficiencyScore = 100;
  }

  return {
    total_cost: totalCost,
    budget_limit: budgetLimit,
    within_budget: budgetLimit === null ? true : totalCost <= budgetLimit,
    connected_hubs: connectedHubs,
    total_mandatory_hubs: totalMandatory,
    is_fully_connected: isFullyConnected,
    redundant_cycle_edges: redundantCycleEdges,
    efficiency_score: Number(efficiencyScore.toFixed(2)),
    optimal_mst_cost: optimalCost,
    optimal_mst_edges: optimalRes.mst_edges
  };
}

const ApiClient = {
  async loadDistrict(districtId) {
    const res = await fetch(`/api/district/${encodeURIComponent(districtId)}`);
    if (!res.ok) throw new Error(`Failed to load district: ${districtId}`);
    return await res.json();
  },

  async evaluatePlan(payload, districtData) {
    try {
      const res = await fetch('/api/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch {
      return computeLocalEvaluation(districtData, payload);
    }
  },

  async loadHeatExtent() {
    try {
      const res = await fetch('/assets/sby_thermo_extent.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const extent = await res.json();
      return {
        imageUrl: '/assets/surabaya_heat_overlay.png',
        bounds: extent.bounds || [
          [-7.35, 112.65],
          [-7.18, 112.83]
        ]
      };
    } catch {
      return null;
    }
  }
};
