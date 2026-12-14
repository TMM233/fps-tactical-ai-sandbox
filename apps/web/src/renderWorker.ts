import type {
  GodStructuredObservation,
  MapDefinition,
  TeamStructuredObservation,
  VisualThemeId,
} from '@sandbox/sim-core/types';
import { TacticalHudRenderer, type HudAliveCounts } from './hud/tacticalHud.js';
import { SceneRenderer } from './renderer/sceneRenderer.js';
import { normalizeVisualThemeId } from './renderer/textures.js';

interface InitMapMsg {
  type: 'init_map';
  mapDef: MapDefinition;
  theme?: string;
}

interface RenderBatchMsg {
  type: 'render_batch';
  tick: number;
  agentIds: number[];
  godObs: GodStructuredObservation;
  teamObsById: Record<string, TeamStructuredObservation>;
  renderOverview?: boolean;
  includeRgb320?: boolean;
  theme?: string;
}

type IncomingWorkerMessage = InitMapMsg | RenderBatchMsg;

/**
 * Headless / browser-backed authentic 3D CS2 WebGL + Tactical HUD frame renderer
 * for external multimodal AI models (`?renderWorker=1&ws=ws://...&theme=cs2`).
 *
 * Uses the exact same `SceneRenderer` (CS2 PBR textures, 1P gun viewmodel + gloved hands,
 * realistic player models, volumetric smoke edges, muzzle flash, tracers) and
 * `TacticalHudRenderer` (crosshair, fair mini-radar, alive counts, HP/armor, ammo/utility,
 * AWP scope overlay, flash/smoke screen effects, kill feed) that human players see.
 */
export function startBridgeRenderWorker(): void {
  const params = new URLSearchParams(window.location.search);
  const wsUrl = params.get('ws') || 'ws://127.0.0.1:18799/renderer';
  const defaultTheme: VisualThemeId = normalizeVisualThemeId(params.get('theme') ?? 'cs2');
  const povW = Math.max(320, Math.min(1280, Number(params.get('w') || 640)));
  const povH = Math.max(180, Math.min(720, Number(params.get('h') || 360)));
  const ovW = 960;
  const ovH = 540;

  // Minimal clean host DOM for offscreen/headless Chrome capture
  document.body.innerHTML = '';
  document.body.style.margin = '0';
  document.body.style.background = '#0b1018';
  document.body.style.overflow = 'hidden';

  const container = document.createElement('div');
  container.style.position = 'relative';
  container.style.width = `${povW}px`;
  container.style.height = `${povH}px`;

  const glCanvas = document.createElement('canvas');
  glCanvas.width = povW;
  glCanvas.height = povH;
  glCanvas.style.position = 'absolute';
  glCanvas.style.left = '0';
  glCanvas.style.top = '0';

  const hudCanvas = document.createElement('canvas');
  hudCanvas.width = povW;
  hudCanvas.height = povH;
  hudCanvas.style.position = 'absolute';
  hudCanvas.style.left = '0';
  hudCanvas.style.top = '0';

  const statusDiv = document.createElement('div');
  statusDiv.style.position = 'fixed';
  statusDiv.style.left = '8px';
  statusDiv.style.bottom = '8px';
  statusDiv.style.color = '#93c5fd';
  statusDiv.style.font = '12px monospace';
  statusDiv.textContent = `RenderWorker booting (${defaultTheme} ${povW}x${povH}) -> ${wsUrl}`;

  container.appendChild(glCanvas);
  container.appendChild(hudCanvas);
  document.body.appendChild(container);
  document.body.appendChild(statusDiv);

  const compCanvas = document.createElement('canvas');
  compCanvas.width = povW;
  compCanvas.height = povH;
  const compCtx = compCanvas.getContext('2d', { willReadFrequently: true })!;

  const rgb320Canvas = document.createElement('canvas');
  rgb320Canvas.width = 320;
  rgb320Canvas.height = 180;
  const rgb320Ctx = rgb320Canvas.getContext('2d', { willReadFrequently: true })!;

  const ovCompCanvas = document.createElement('canvas');
  ovCompCanvas.width = ovW;
  ovCompCanvas.height = ovH;
  const ovCompCtx = ovCompCanvas.getContext('2d')!;

  const sceneRenderer = new SceneRenderer(glCanvas);
  const hudRenderer = new TacticalHudRenderer(hudCanvas);
  sceneRenderer.setVisualTheme(defaultTheme);
  sceneRenderer.resize(povW, povH);
  hudRenderer.resize(povW, povH);

  let loadedMapDef: MapDefinition | null = null;
  let activeTheme: VisualThemeId = defaultTheme;

  const computeAliveCounts = (godObs: GodStructuredObservation): HudAliveCounts => {
    let ctAlive = 0;
    let tAlive = 0;
    let ctTotal = 0;
    let tTotal = 0;
    for (const a of godObs.world.agents) {
      if (a.team === 'CT') {
        ctTotal += 1;
        if (a.alive) ctAlive += 1;
      } else {
        tTotal += 1;
        if (a.alive) tAlive += 1;
      }
    }
    return { CT: ctAlive, T: tAlive, ctTotal, tTotal };
  };

  const rgbaToRgbBase64 = (rgba: Uint8ClampedArray, pixelCount: number): string => {
    const rgb = new Uint8Array(pixelCount * 3);
    for (let i = 0, j = 0; i < pixelCount; i++, j += 3) {
      const k = i * 4;
      rgb[j] = rgba[k]!;
      rgb[j + 1] = rgba[k + 1]!;
      rgb[j + 2] = rgba[k + 2]!;
    }
    // Chunked binary string to avoid call-stack limits
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < rgb.length; i += chunk) {
      bin += String.fromCharCode(...rgb.subarray(i, Math.min(i + chunk, rgb.length)));
    }
    return btoa(bin);
  };

  const connect = (): void => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener('open', () => {
      statusDiv.textContent = `RenderWorker connected (${activeTheme} ${povW}x${povH})`;
      ws.send(JSON.stringify({ type: 'worker_ready', width: povW, height: povH, theme: activeTheme }));
    });

    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as IncomingWorkerMessage;
        if (msg.type === 'init_map') {
          if (msg.theme) {
            activeTheme = normalizeVisualThemeId(msg.theme);
            sceneRenderer.setVisualTheme(activeTheme);
          }
          loadedMapDef = msg.mapDef;
          sceneRenderer.loadMap(msg.mapDef, false);
          sceneRenderer.resetOverheadCamera();
          statusDiv.textContent = `Map loaded: ${msg.mapDef.id} · theme=${activeTheme}`;
          ws.send(JSON.stringify({ type: 'map_ready', mapId: msg.mapDef.id, theme: activeTheme }));
          return;
        }

        if (msg.type === 'render_batch') {
          if (!loadedMapDef) return;
          if (msg.theme) {
            const nextTheme = normalizeVisualThemeId(msg.theme);
            if (nextTheme !== activeTheme) {
              activeTheme = nextTheme;
              sceneRenderer.setVisualTheme(activeTheme);
            }
          }

          const t0 = performance.now();
          const aliveCounts = computeAliveCounts(msg.godObs);
          const framesPng: Record<string, string> = {};
          const framesRgb320: Record<string, string> = {};

          // 1. Render every requested agent's 100% authentic human CS2 1P view (gun + hands + HUD!)
          sceneRenderer.resize(povW, povH);
          hudRenderer.resize(povW, povH);
          for (const id of msg.agentIds) {
            const teamObs = msg.teamObsById[String(id)] ?? null;
            sceneRenderer.renderFrame(
              0.016,
              {
                accessMode: 'multimodal_nonintrusive',
                teamCameraMode: 'pov',
                focalAgentId: id,
                followSelected: true,
                showFovCones: false,
                showZoneLabels: false,
                showTeamRays: false,
                humanPointerLocked: true,
              },
              msg.godObs,
              teamObs,
            );

            hudRenderer.render({
              accessMode: 'multimodal_nonintrusive',
              teamCameraMode: 'pov',
              mapDef: loadedMapDef,
              godObs: msg.godObs,
              teamObs,
              toggles: {
                showRadar: true,
                showDamageArc: true,
                showCrosshair: true,
              },
              aliveCounts,
            });

            compCtx.clearRect(0, 0, povW, povH);
            compCtx.drawImage(glCanvas, 0, 0, povW, povH);
            compCtx.drawImage(hudCanvas, 0, 0, povW, povH);

            const dataUrl = compCanvas.toDataURL('image/png');
            framesPng[String(id)] = dataUrl.slice('data:image/png;base64,'.length);

            if (msg.includeRgb320) {
              rgb320Ctx.drawImage(compCanvas, 0, 0, 320, 180);
              const imgData = rgb320Ctx.getImageData(0, 0, 320, 180);
              framesRgb320[String(id)] = rgbaToRgbBase64(imgData.data, 320 * 180);
            }
          }

          // 2. Optionally render crisp 960x540 3D CS2 God Overview for the Live Director & Demo Video!
          let overviewPng: string | null = null;
          if (msg.renderOverview) {
            sceneRenderer.resize(ovW, ovH);
            hudRenderer.resize(ovW, ovH);
            sceneRenderer.renderFrame(
              0.016,
              {
                accessMode: 'god_structured',
                teamCameraMode: 'overhead',
                focalAgentId: null,
                followSelected: false,
                showFovCones: true,
                showZoneLabels: true,
                showTeamRays: false,
                humanPointerLocked: false,
              },
              msg.godObs,
              null,
            );
            hudRenderer.render({
              accessMode: 'god_structured',
              teamCameraMode: 'overhead',
              mapDef: loadedMapDef,
              godObs: msg.godObs,
              teamObs: null,
              toggles: {
                showRadar: false,
                showDamageArc: false,
                showCrosshair: false,
              },
              aliveCounts,
            });
            ovCompCtx.clearRect(0, 0, ovW, ovH);
            ovCompCtx.drawImage(glCanvas, 0, 0, ovW, ovH);
            ovCompCtx.drawImage(hudCanvas, 0, 0, ovW, ovH);
            overviewPng = ovCompCanvas.toDataURL('image/png').slice('data:image/png;base64,'.length);
          }

          const elapsedMs = Math.round(performance.now() - t0);
          statusDiv.textContent = `Rendered tick=${msg.tick} (${msg.agentIds.length} POVs${overviewPng ? ' + 3D overview' : ''}) in ${elapsedMs}ms`;
          ws.send(
            JSON.stringify({
              type: 'render_result',
              tick: msg.tick,
              elapsedMs,
              width: povW,
              height: povH,
              framesPng,
              ...(msg.includeRgb320 ? { framesRgb320 } : {}),
              ...(overviewPng ? { overviewPng } : {}),
            }),
          );
        }
      } catch (err) {
        ws.send(
          JSON.stringify({
            type: 'worker_error',
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    });

    ws.addEventListener('close', () => {
      statusDiv.textContent = 'RenderWorker disconnected, retrying...';
      setTimeout(connect, 1000);
    });
  };

  connect();
}
