import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { GameView } from '@bang/contracts';
import { playTableSound, tableFeedback } from './table-feedback.js';

const SOUND_KEY = 'bang.table.sound';

export function useTableFeedback(game: GameView, root: RefObject<HTMLElement | null>) {
  const [soundOn, setSoundOn] = useState(() => {
    try {
      return localStorage.getItem(SOUND_KEY) !== 'off';
    } catch {
      return true;
    }
  });
  const previous = useRef(game);
  const audio = useRef<AudioContext | null>(null);

  // Mobile browsers require creating/resuming the context inside a user gesture.
  const unlock = useCallback(() => {
    if (typeof AudioContext === 'undefined' || audio.current?.state === 'running') return;
    try {
      audio.current ??= new AudioContext();
      void audio.current.resume().catch(() => {});
    } catch {
      // Audio can be unavailable while the table remains fully playable.
    }
  }, []);

  useEffect(() => {
    if (!soundOn) return;
    document.addEventListener('click', unlock, true);
    document.addEventListener('keydown', unlock, true);
    return () => {
      document.removeEventListener('click', unlock, true);
      document.removeEventListener('keydown', unlock, true);
      void audio.current?.close().catch(() => {});
      audio.current = null;
    };
  }, [soundOn, unlock]);

  useEffect(() => {
    const feedback = tableFeedback(previous.current, game);
    previous.current = game;
    if (!feedback || document.hidden) return;
    if (feedback.sound && soundOn && audio.current) playTableSound(audio.current, feedback.sound);

    if (!root.current || !window.matchMedia('(prefers-reduced-motion: no-preference)').matches)
      return;
    const animate = (selector: string, frames: Keyframe[]) =>
      root.current
        ?.querySelector(selector)
        ?.animate?.(frames, { duration: 280, easing: 'ease-out' });
    for (const card of feedback.newCards) {
      animate(`[data-hand-card="${CSS.escape(card.id)}"] > button`, [
        { translate: '0 -32px', opacity: 0.25 },
        { translate: '0 0', opacity: 1 },
      ]);
    }
    if (feedback.drew) animate('.pile-deck', [{ rotate: '-9deg' }, { rotate: '-3deg' }]);
    if (feedback.discardChanged)
      animate('.pile-discard', [
        { translate: '0 -20px', rotate: '-8deg' },
        { translate: '0 0', rotate: '4deg' },
      ]);
    for (const seatId of new Set(feedback.damage)) {
      animate(`[data-seat="${CSS.escape(seatId)}"] .life-tokens`, [
        { translate: '0 0' },
        { translate: '-5px 0' },
        { translate: '4px 0' },
        { translate: '0 0' },
      ]);
    }
  }, [game, root, soundOn]);

  const toggleSound = () => {
    if (!soundOn) unlock();
    setSoundOn(!soundOn);
    try {
      localStorage.setItem(SOUND_KEY, soundOn ? 'off' : 'on');
    } catch {
      // The preference still applies for this session.
    }
  };
  return { soundOn, toggleSound };
}
