import React from 'react';
import { Activity, X, Wifi, ShieldCheck, ArrowUpRight, ArrowDownLeft, RefreshCw } from 'lucide-react';

function getQualityBadge(rttMs, lossPct, iceState) {
  if (iceState === 'failed' || iceState === 'disconnected') {
    return { label: iceState, cls: 'bg-rose-500/20 text-rose-300 border-rose-500/40' };
  }
  if (rttMs === null) {
    return { label: 'Connecting', cls: 'bg-slate-800 text-slate-300 border-slate-700' };
  }
  if (rttMs < 130 && lossPct < 2) {
    return { label: 'Good', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
  }
  if (rttMs < 260 && lossPct < 5) {
    return { label: 'Fair', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
  }
  return { label: 'Poor', cls: 'bg-rose-500/20 text-rose-300 border-rose-500/40' };
}

function getRouteBadgeCls(routeType) {
  if (routeType === 'TURN Relay') return 'bg-sky-500/15 text-sky-300 border-sky-500/30';
  if (routeType === 'STUN P2P' || routeType === 'Direct P2P') {
    return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
  }
  return 'bg-slate-800 text-slate-400 border-slate-700';
}

export default function NetworkStatsModal({
  isOpen,
  onClose,
  peers = [],
  summary,
  hasTurnConfigured,
  socketStatus,
  onRefreshNow
}) {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl rounded-2xl bg-slate-900 border border-slate-700/80 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
              <Activity className="w-4 h-4 text-emerald-400" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <span>WebRTC Network Health & Stats</span>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${summary?.pillCls || 'bg-slate-800 text-slate-300 border-slate-700'}`}>
                  {summary?.label || 'Ready'}
                </span>
              </h3>
              <p className="text-[11px] text-slate-400">
                Real-time RTCPeerConnection telemetry refreshed every 3.5s
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              onClick={onRefreshNow}
              title="Refresh stats immediately"
              className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
            <button
              onClick={onClose}
              className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Summary Strip */}
        <div className="px-5 py-3 bg-slate-950/60 border-b border-slate-800/80 grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
          <div className="rounded-xl bg-slate-900/90 border border-slate-800 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">Signaling</div>
            <div className="font-semibold text-white mt-0.5 capitalize">{socketStatus || 'connected'}</div>
          </div>
          <div className="rounded-xl bg-slate-900/90 border border-slate-800 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">Peak Ping</div>
            <div className="font-mono font-semibold text-white mt-0.5">
              {summary?.maxRttMs !== null && summary?.maxRttMs !== undefined ? `${summary.maxRttMs} ms` : '--'}
            </div>
          </div>
          <div className="rounded-xl bg-slate-900/90 border border-slate-800 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">Active Links</div>
            <div className="font-mono font-semibold text-white mt-0.5">{peers.length}</div>
          </div>
          <div className="rounded-xl bg-slate-900/90 border border-slate-800 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-400 flex items-center gap-1">
              <ShieldCheck className="w-3 h-3 text-sky-400" />
              <span>TURN Relay</span>
            </div>
            <div className={`font-semibold mt-0.5 ${hasTurnConfigured ? 'text-emerald-400' : 'text-amber-300'}`}>
              {hasTurnConfigured ? 'Configured' : 'STUN Only'}
            </div>
          </div>
        </div>

        {/* Peer Connections List */}
        <div className="p-5 max-h-[60vh] overflow-y-auto space-y-2.5">
          {peers.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-700/80 bg-slate-950/50 py-10 px-4 text-center">
              <Wifi className="w-8 h-8 text-slate-500 mx-auto mb-2" />
              <p className="text-sm font-medium text-slate-300">No active WebRTC peer connections yet</p>
              <p className="text-xs text-slate-500 mt-1">
                Invite a friend with the room link to see live latency, packet loss, bitrate, and P2P vs. TURN route stats.
              </p>
            </div>
          ) : (
            peers.map((peer) => {
              const badge = getQualityBadge(peer.rttMs, peer.lossPct, peer.iceState);
              return (
                <div
                  key={peer.key}
                  className="rounded-xl bg-slate-950/75 border border-slate-800 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-sm text-white">{peer.username}</span>
                      <span className="px-2 py-0.5 rounded bg-slate-800 text-[10px] font-medium text-slate-300">
                        {peer.streamKind}
                      </span>
                      <span className={`px-2 py-0.5 rounded border text-[10px] font-semibold ${getRouteBadgeCls(peer.routeType)}`}>
                        {peer.routeType}
                      </span>
                      <span className={`px-2 py-0.5 rounded border text-[10px] font-semibold capitalize ${badge.cls}`}>
                        {badge.label}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 font-mono">
                      ICE: {peer.iceState || 'unknown'} • Conn: {peer.connState || 'unknown'}
                    </div>
                  </div>

                  <div className="grid grid-cols-4 gap-3 text-right sm:text-left border-t sm:border-t-0 pt-2 sm:pt-0 border-slate-800/80">
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">Ping</div>
                      <div className="text-xs font-mono font-semibold text-white">
                        {peer.rttMs !== null ? `${peer.rttMs} ms` : '--'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">Jitter</div>
                      <div className="text-xs font-mono font-semibold text-slate-200">
                        {peer.jitterMs !== null ? `${peer.jitterMs} ms` : '--'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">Loss</div>
                      <div className={`text-xs font-mono font-semibold ${peer.lossPct >= 5 ? 'text-rose-400' : peer.lossPct >= 2 ? 'text-amber-300' : 'text-emerald-400'}`}>
                        {peer.lossPct}%
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500 uppercase">Rate</div>
                      <div className="text-[11px] font-mono text-slate-300 flex flex-col">
                        <span className="inline-flex items-center justify-end sm:justify-start gap-0.5 text-sky-300">
                          <ArrowUpRight className="w-3 h-3" />
                          {peer.upKbps}k
                        </span>
                        <span className="inline-flex items-center justify-end sm:justify-start gap-0.5 text-emerald-300">
                          <ArrowDownLeft className="w-3 h-3" />
                          {peer.downKbps}k
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
