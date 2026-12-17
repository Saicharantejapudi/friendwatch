import React from 'react';

export const REACTION_EMOJIS = ['😂', '🔥', '❤️', '😮', '👏', '🍿'];

/**
 * Floating translucent reaction overlay rendered inside the main video stage.
 */
export default function ReactionOverlay({ reactions }) {
  if (!reactions || reactions.length === 0) return null;

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden z-20">
      {reactions.map((item) => (
        <div
          key={item.id}
          style={{ right: `${item.offsetX}px` }}
          className="absolute bottom-6 flex flex-col items-center animate-float-reaction select-none"
        >
          <span className="text-2xl sm:text-3xl drop-shadow-[0_4px_10px_rgba(0,0,0,0.85)]">
            {item.emoji}
          </span>
          <span className="mt-0.5 px-1.5 py-0.5 rounded-full bg-slate-900/80 border border-slate-700/70 text-[9px] font-medium text-slate-200 backdrop-blur-xs max-w-[84px] truncate">
            {item.username}
          </span>
        </div>
      ))}
    </div>
  );
}
