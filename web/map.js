(() => {
  const COST_UNIT = 'pts';

  const state = {
    districtId: 'its_biologi',
    district: null,
    mode: 'walkways', // 'parks' | 'walkways'
    uhiLayerType: 'zones', // 'zones' | 'hvi' | 'anomaly'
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

  map.createPane('uhiHeatPane');
  map.getPane('uhiHeatPane').style.zIndex = 350;
  map.getPane('uhiHeatPane').style.pointerEvents = 'none';

  const osmTileLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  }).addTo(map);

  osmTileLayer.on('tileerror', () => {
    // If OSM tiles can't load (e.g., offline or blocked), keep the clean cream map canvas visible
    osmTileLayer.setOpacity(0);
  });

  // Clean pastel canvas base (no external tile 403 issues); toggle UHI Heat Layer for raster overlay
  const uhiLayerGroup = L.layerGroup().addTo(map);
  const uhiCache = {};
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
  const uhiLayerSelect = document.getElementById('uhiLayerSelect');
  const resetBtn = document.getElementById('resetBtn');
  const mstBtn = document.getElementById('mstBtn');

  const budgetText = document.getElementById('budgetText');
  const optimalText = document.getElementById('optimalText');
  const spentText = document.getElementById('spentText');
  const statusText = document.getElementById('statusText');
  const scoreText = document.getElementById('scoreText');

  function formatCost(value) {
    const num = Number(value);
    if (value === null || value === undefined || Number.isNaN(num)) {
      return '-';
    }
    return `${num.toFixed(2)} ${COST_UNIT}`;
  }

  function getShortParkLabel(node, fallbackIndex) {
    if (node.code) return String(node.code).toUpperCase();
    const match = String(node.id || node.name || '').match(/\bC\d+\b/i);
    return match ? match[0].toUpperCase() : `C${fallbackIndex + 1}`;
  }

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

  function getEdgeStyle(edge, isBuilt, isBlocked, isSpiked, isRedundant) {
    if (isBlocked) {
      return { color: '#8b1e24', weight: 4.5, opacity: 0.9, dashArray: '6, 6' };
    }
    if (isRedundant) {
      return { color: '#b81d74', weight: 5.5, opacity: 0.96, dashArray: '7, 5' };
    }
    if (edge.pre_shaded || Number(edge.weight) === 0) {
      return { color: '#1f8a52', weight: 3.8, opacity: 0.88, dashArray: null };
    }
    if (isBuilt) {
      return { color: '#e07a22', weight: 5, opacity: 0.95, dashArray: null };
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
    const cycleSet = new Set(state.evalResult.redundant_cycle_edges || []);
    const spikeSet = new Set(getHeatSpikeEdgeIds());

    for (const edge of state.district.edges || []) {
      const latLngs = getEdgeLatLngs(edge, nodeById);
      if (latLngs.length < 2) continue;

      const isBuilt = state.builtEdges.has(edge.id);
      const isBlocked = state.blockedEdges.has(edge.id);
      const isSpiked = spikeSet.has(edge.id);
      const isRedundant = cycleSet.has(edge.id);
      const effWeight = getEffectiveWeight(edge, spikeSet);

      const poly = L.polyline(
        latLngs,
        getEdgeStyle(edge, isBuilt, isBlocked, isSpiked, isRedundant)
      );

      const roadName = edge.name || edge.id;
      const cycleNote = isRedundant ? ' [Redundant Loop! Click to Undo]' : '';
      poly.bindTooltip(`${roadName} / Cost: ${formatCost(effWeight)}${cycleNote}`, {
        direction: 'center',
        sticky: true,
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

    let parkIndex = 0;
    for (const node of state.district.nodes || []) {
      const isActivatedPark = node.type === 'candidate_park' && state.activeParks.has(node.id);

      if (node.type === 'candidate_park') {
        const shortLabel = getShortParkLabel(node, parkIndex++);
        const fullName = node.name || node.id;
        const costFormatted = formatCost(node.build_cost ?? 0);

        const marker = L.marker([node.lat, node.lon], {
          icon: createStarIcon(isActivatedPark)
        });

        marker.bindTooltip(shortLabel, {
          permanent: true,
          direction: 'bottom',
          offset: [0, 8],
          className: 'node-name-label'
        });

        marker.on('mouseover', () => {
          marker.unbindTooltip();
          marker.bindTooltip(`${fullName} (${shortLabel}) / Cost: ${costFormatted}`, {
            permanent: false,
            direction: 'top',
            offset: [0, -10],
            className: 'node-name-label'
          }).openTooltip();
        });

        marker.on('mouseout', () => {
          marker.closeTooltip();
          marker.unbindTooltip();
          marker.bindTooltip(shortLabel, {
            permanent: true,
            direction: 'bottom',
            offset: [0, 8],
            className: 'node-name-label'
          });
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

        circle.bindTooltip(`${node.name || node.id} (${node.id})`, {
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

    spentText.textContent = formatCost(spent);
    optimalText.textContent = formatCost(optCost);

    budgetText.classList.remove('over-budget');
    if (!state.budgetPlanEnabled || limit === null) {
      budgetText.textContent = '-';
    } else {
      const remaining = Number((limit - spent).toFixed(2));
      budgetText.textContent = `${formatCost(remaining)} / ${formatCost(limit)}`;
      if (remaining < 0) {
        budgetText.classList.add('over-budget');
      }
    }

    const connText = res.is_fully_connected
      ? `Connected (${res.connected_hubs}/${res.total_mandatory_hubs} Hubs)`
      : `Disconnected (${res.connected_hubs}/${res.total_mandatory_hubs} Hubs)`;

    const cycleNote =
      res.redundant_cycle_edges && res.redundant_cycle_edges.length > 0
        ? ` | Cycles: ${res.redundant_cycle_edges.length} (${res.redundant_cycle_edges.join(', ')})`
        : '';

    statusText.textContent = `${connText}${cycleNote}`;
    scoreText.textContent = `${Number(res.efficiency_score ?? 0).toFixed(0)}%`;
  }

  function getUhiFeatureStyle(feature, layerType) {
    const props = feature?.properties || {};
    let fillColor = '#f6ad55';

    // Color by HVI class/score when present
    if (props.kelas) {
      const kelas = String(props.kelas).toUpperCase();
      if (kelas === 'SIAGA' || kelas === 'HIGH' || kelas === 'VERY_HOT') {
        fillColor = '#e53e3e';
      } else if (kelas === 'WASPADA' || kelas === 'MODERATE') {
        fillColor = '#ed8936';
      } else {
        fillColor = '#68d391';
      }
    } else if (typeof props.hvi === 'number') {
      fillColor = props.hvi >= 55 ? '#e53e3e' : props.hvi >= 45 ? '#ed8936' : '#68d391';
    } else if (layerType === 'anomaly') {
      fillColor = '#d53f8c';
    } else if (layerType === 'zones') {
      fillColor = '#dd6b20';
    }

    return {
      pane: 'uhiHeatPane',
      color: '#2d3748',
      weight: 1,
      opacity: 0.45,
      fillColor,
      fillOpacity: 0.32,
      interactive: false // Ensures clicks pass through to road polylines
    };
  }

  async function syncUhiOverlay() {
    uhiLayerGroup.clearLayers();
    if (!state.showHeatOverlay) return;

    const layerKey = state.uhiLayerType;
    if (!uhiCache[layerKey]) {
      uhiCache[layerKey] = await ApiClient.loadUhiLayer(layerKey);
    }

    const geoJsonData = uhiCache[layerKey];
    if (!geoJsonData) return;

    const geoLayer = L.geoJSON(geoJsonData, {
      pane: 'uhiHeatPane',
      interactive: false,
      style: (feature) => getUhiFeatureStyle(feature, layerKey)
    });

    geoLayer.addTo(uhiLayerGroup);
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

  async function initZones() {
    try {
      const districts = await ApiClient.listDistricts();
      if (Array.isArray(districts) && districts.length > 0) {
        const currentValue = zoneSelect.value || state.districtId;
        zoneSelect.innerHTML = '';
        for (const d of districts) {
          const opt = document.createElement('option');
          opt.value = d.district_id;
          opt.textContent = d.name || d.district_id;
          zoneSelect.appendChild(opt);
        }
        const hasCurrent = districts.some((d) => d.district_id === currentValue);
        zoneSelect.value = hasCurrent ? currentValue : districts[0].district_id;
        state.districtId = zoneSelect.value;
      }
    } catch {
      // Keep fallback options already present in #zoneSelect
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
      customBudgetInput.value =
        state.district.budget_limit !== null && state.district.budget_limit !== undefined
          ? Number(state.district.budget_limit).toFixed(2)
          : '';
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

  heatOverlayToggle.addEventListener('change', async (e) => {
    state.showHeatOverlay = e.target.checked;
    await syncUhiOverlay();
  });

  if (uhiLayerSelect) {
    uhiLayerSelect.addEventListener('change', async (e) => {
      state.uhiLayerType = e.target.value;
      if (state.showHeatOverlay) {
        await syncUhiOverlay();
      }
    });
  }

  mstBtn.addEventListener('click', () => {
    state.showOptimalMst = !state.showOptimalMst;
    mstBtn.classList.toggle('is-active', state.showOptimalMst);
    renderGraph();
  });

  resetBtn.addEventListener('click', () => loadDistrict(state.districtId));

  (async () => {
    await initZones();
    await loadDistrict(state.districtId);
  })();
})();
