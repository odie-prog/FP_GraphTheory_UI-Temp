(() => {
  const state = {
    districtId: 'its_biologi',
    district: null,
    mode: 'walkways', // 'parks' | 'walkways'
    eventActive: false,
    blockMode: false,
    budgetPlanEnabled: true,
    customBudget: null,
    showOptimalMst: false,
    showHeatOverlay: false,
    activeParks: new Set(),
    builtEdges: new Set(),
    blockedEdges: new Set(),
    evalResult: {
      total_cost: 0,
      budget_limit: null,
      within_budget: true,
      connected_hubs: 0,
      total_mandatory_hubs: 0,
      is_fully_connected: false,
      redundant_cycle_edges: [],
      efficiency_score: 0,
      optimal_mst_cost: 0,
      optimal_mst_edges: []
    }
  };

  const map = L.map('map', {
    zoomControl: true,
    attributionControl: false
  }).setView([-7.283, 112.7965], 15);
  
  const osmTileLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  }).addTo(map);

  osmTileLayer.on('tileerror', () => {
    // If OSM tiles can't load (e.g., offline or blocked), keep the clean cream map canvas visible
    osmTileLayer.setOpacity(0);
  });

  // Clean pastel canvas base (no external tile 403 issues); toggle UHI Heat Layer for raster overlay
  const edgeLayerGroup = L.layerGroup().addTo(map);
  const mstLayerGroup = L.layerGroup().addTo(map);
  const nodeLayerGroup = L.layerGroup().addTo(map);
  let heatImageOverlay = null;

  // DOM references
  const zoneSelect = document.getElementById('zoneSelect');
  const eventToggle = document.getElementById('eventToggle');
  const blockRoadsToggle = document.getElementById('blockRoadsToggle');
  const budgetPlanToggle = document.getElementById('budgetPlanToggle');
  const customBudgetBox = document.getElementById('customBudgetBox');
  const customBudgetInput = document.getElementById('customBudgetInput');
  const heatOverlayToggle = document.getElementById('heatOverlayToggle');
  const resetBtn = document.getElementById('resetBtn');
  const mstBtn = document.getElementById('mstBtn');

  const budgetText = document.getElementById('budgetText');
  const optimalText = document.getElementById('optimalText');
  const spentText = document.getElementById('spentText');
  const statusText = document.getElementById('statusText');
  const scoreText = document.getElementById('scoreText');

  function getActiveBudgetLimit() {
    if (!state.budgetPlanEnabled) return null;
    if (state.customBudget !== null && !Number.isNaN(state.customBudget)) {
      return state.customBudget;
    }
    return state.district ? Number(state.district.budget_limit) : null;
  }

  function getHeatSpikeEdgeIds() {
    if (!state.eventActive || !state.district) return [];
    return state.district.edges
      .filter((e) => !e.pre_shaded && e.heat_zone === 'very_hot')
      .map((e) => e.id);
  }

  function createStarIcon(isActivated) {
    const fill = isActivated ? '#9be845' : '#f2b866';
    const stroke = isActivated ? '#598f1b' : '#b87a28';
    return L.divIcon({
      className: 'candidate-star-marker',
      iconSize: [24, 24],
      iconAnchor: [12, 12],
      html: `
        <svg viewBox="0 0 24 24" width="24" height="24" style="cursor:pointer;">
          <polygon
            points="12,1.5 15.1,7.6 22,6 17.6,11.8 22,17.6 15.1,16 12,22.5 8.9,16 2,17.6 6.4,11.8 2,6 8.9,7.6"
            fill="${fill}" stroke="${stroke}" stroke-width="1.5"
          />
        </svg>`
    });
  }

  function getEffectiveWeight(edge, spikeSet) {
    const baseW = Number(edge.weight) || 0;
    if (spikeSet.has(edge.id) && baseW > 0) {
      return Number((baseW * 1.5).toFixed(2));
    }
    return baseW;
  }

  function getEdgeStyle(edge, isBuilt, isBlocked, isSpiked) {
    if (isBlocked) {
      return { color: '#8b1e24', weight: 4.5, opacity: 0.9, dashArray: '6, 6' };
    }
    if (isBuilt) {
      return { color: '#2b6cb0', weight: 5, opacity: 0.95, dashArray: null };
    }
    if (edge.pre_shaded || Number(edge.weight) === 0) {
      return { color: '#1f8a52', weight: 3.5, opacity: 0.85, dashArray: null };
    }
    if (edge.heat_zone === 'very_hot' || isSpiked) {
      return { color: '#df4747', weight: 3, opacity: 0.75, dashArray: null };
    }
    return { color: '#f29ca3', weight: 3, opacity: 0.8, dashArray: null };
  }

  function getEdgeLatLngs(edge, nodeById) {
    if (Array.isArray(edge.coords) && edge.coords.length >= 2) {
      return edge.coords;
    }
    const a = nodeById[edge.u];
    const b = nodeById[edge.v];
    if (!a || !b) return [];
    return [
      [a.lat, a.lon],
      [b.lat, b.lon]
    ];
  }

  async function refreshEvaluation() {
    if (!state.district) return;

    state.evalResult = await ApiClient.evaluatePlan(
      {
        district_id: state.districtId,
        selected_edges: [...state.builtEdges],
        activated_parks: [...state.activeParks],
        blocked_edges: [...state.blockedEdges],
        heat_spike_edges: getHeatSpikeEdgeIds(),
        budget_limit: getActiveBudgetLimit()
      },
      state.district
    );

    renderGraph();
    renderHud();
  }

  function renderGraph() {
    edgeLayerGroup.clearLayers();
    mstLayerGroup.clearLayers();
    nodeLayerGroup.clearLayers();

    if (!state.district) return;

    const nodeById = Object.fromEntries((state.district.nodes || []).map((n) => [n.id, n]));
    const mstSet = new Set(state.evalResult.optimal_mst_edges || []);
    const spikeSet = new Set(getHeatSpikeEdgeIds());

    for (const edge of state.district.edges || []) {
      const latLngs = getEdgeLatLngs(edge, nodeById);
      if (latLngs.length < 2) continue;

      const isBuilt = state.builtEdges.has(edge.id);
      const isBlocked = state.blockedEdges.has(edge.id);
      const isSpiked = spikeSet.has(edge.id);
      const effWeight = getEffectiveWeight(edge, spikeSet);

      const poly = L.polyline(latLngs, getEdgeStyle(edge, isBuilt, isBlocked, isSpiked));

      poly.bindTooltip(`${edge.id}: w = ${effWeight}`, {
        direction: 'center',
        className: 'edge-weight-label'
      });

      poly.on('click', () => {
        if (state.blockMode) {
          if (state.blockedEdges.has(edge.id)) {
            state.blockedEdges.delete(edge.id);
          } else {
            state.blockedEdges.add(edge.id);
            state.builtEdges.delete(edge.id);
          }
          refreshEvaluation();
          return;
        }

        if (state.mode !== 'walkways' || isBlocked) return;

        if (state.builtEdges.has(edge.id)) {
          state.builtEdges.delete(edge.id);
        } else {
          state.builtEdges.add(edge.id);
        }
        refreshEvaluation();
      });

      poly.addTo(edgeLayerGroup);

      if (state.showOptimalMst && mstSet.has(edge.id)) {
        L.polyline(latLngs, {
          color: '#f3bd66',
          weight: 5,
          opacity: 1,
          dashArray: '8, 7',
          interactive: false
        }).addTo(mstLayerGroup);
      }
    }

    for (const node of state.district.nodes || []) {
      const isActivatedPark = node.type === 'candidate_park' && state.activeParks.has(node.id);

      if (node.type === 'candidate_park') {
        const marker = L.marker([node.lat, node.lon], {
          icon: createStarIcon(isActivatedPark)
        });

        marker.bindTooltip(`${node.id} ${node.name} (${node.build_cost})`, {
          permanent: true,
          direction: 'bottom',
          offset: [0, 8],
          className: 'node-name-label'
        });

        marker.on('click', () => {
          if (state.mode !== 'parks') return;
          if (state.activeParks.has(node.id)) {
            state.activeParks.delete(node.id);
          } else {
            state.activeParks.add(node.id);
          }
          refreshEvaluation();
        });

        marker.addTo(nodeLayerGroup);
      } else {
        const isGreen = node.type === 'green_hub';
        const circle = L.circleMarker([node.lat, node.lon], {
          radius: 9,
          color: isGreen ? '#598f1b' : '#498d96',
          weight: 2,
          fillColor: isGreen ? '#9be845' : '#9ad8e0',
          fillOpacity: 0.95
        });

        circle.bindTooltip(`${node.id}: ${node.name}`, {
          direction: 'bottom',
          offset: [0, 8],
          className: 'node-name-label'
        });

        circle.addTo(nodeLayerGroup);
      }
    }
  }

  function renderHud() {
    const res = state.evalResult;
    const spent = Number(res.total_cost ?? 0);
    const optCost = Number(res.optimal_mst_cost ?? state.district?.optimal_mst_cost ?? 0);
    const limit = getActiveBudgetLimit();

    spentText.textContent = spent.toFixed(2);
    optimalText.textContent = optCost.toFixed(2);

    budgetText.classList.remove('over-budget');
    if (!state.budgetPlanEnabled || limit === null) {
      budgetText.textContent = '-';
    } else {
      const remaining = Number((limit - spent).toFixed(2));
      budgetText.textContent = `${remaining} / ${limit}`;
      if (remaining < 0) {
        budgetText.classList.add('over-budget');
      }
    }

    const connText = res.is_fully_connected
      ? `Connected (${res.connected_hubs}/${res.total_mandatory_hubs} Hubs)`
      : `Disconnected (${res.connected_hubs}/${res.total_mandatory_hubs} Hubs)`;

    const cycleNote =
      res.redundant_cycle_edges && res.redundant_cycle_edges.length > 0
        ? ` | Cycles: ${res.redundant_cycle_edges.length}`
        : '';

    statusText.textContent = `${connText}${cycleNote}`;
    scoreText.textContent = `${Number(res.efficiency_score ?? 0).toFixed(0)}%`;
  }

  async function toggleHeatOverlay(enabled) {
    if (enabled) {
      if (!heatImageOverlay) {
        const meta = await ApiClient.loadHeatExtent();
        if (meta) {
          heatImageOverlay = L.imageOverlay(meta.imageUrl, meta.bounds, { opacity: 0.55 });
        }
      }
      if (heatImageOverlay) heatImageOverlay.addTo(map);
    } else if (heatImageOverlay) {
      map.removeLayer(heatImageOverlay);
    }
  }

  async function loadDistrict(districtId) {
    state.districtId = districtId;
    state.activeParks.clear();
    state.builtEdges.clear();
    state.blockedEdges.clear();
    state.blockMode = false;
    state.customBudget = null;
    if (blockRoadsToggle) blockRoadsToggle.checked = false;
    map.getContainer().style.cursor = '';

    state.district = await ApiClient.loadDistrict(districtId);

    if (customBudgetInput) {
      customBudgetInput.value = state.district.budget_limit ?? '';
    }

    // Pre-select pre-shaded (w = 0) corridors initially
    for (const edge of state.district.edges || []) {
      if (edge.pre_shaded || Number(edge.weight) === 0) {
        state.builtEdges.add(edge.id);
      }
    }

    const center = state.district.center || [-7.283, 112.7965];
    map.setView(center, 15);
    map.invalidateSize();
    await refreshEvaluation();
  }

  zoneSelect.addEventListener('change', (e) => loadDistrict(e.target.value));

  document.querySelectorAll('input[name="buildMode"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      state.mode = e.target.value;
    });
  });

  eventToggle.addEventListener('change', (e) => {
    state.eventActive = e.target.checked;
    refreshEvaluation();
  });

  if (blockRoadsToggle) {
    blockRoadsToggle.addEventListener('change', (e) => {
      state.blockMode = e.target.checked;
      map.getContainer().style.cursor = state.blockMode ? 'not-allowed' : '';
    });
  }

  if (budgetPlanToggle) {
    budgetPlanToggle.addEventListener('change', (e) => {
      state.budgetPlanEnabled = e.target.checked;
      customBudgetBox.classList.toggle('is-disabled', !state.budgetPlanEnabled);
      renderHud();
    });
  }

  if (customBudgetInput) {
    customBudgetInput.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      state.customBudget = Number.isNaN(val) ? null : val;
      renderHud();
    });
  }

  heatOverlayToggle.addEventListener('change', (e) => {
    state.showHeatOverlay = e.target.checked;
    toggleHeatOverlay(state.showHeatOverlay);
  });

  mstBtn.addEventListener('click', () => {
    state.showOptimalMst = !state.showOptimalMst;
    mstBtn.classList.toggle('is-active', state.showOptimalMst);
    renderGraph();
  });

  resetBtn.addEventListener('click', () => loadDistrict(state.districtId));

  loadDistrict(state.districtId);
})();
