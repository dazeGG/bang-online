import type { GameView } from '@bang/contracts';

export type TableSound = 'card' | 'shot' | 'damage' | 'heal';

export function tableFeedback(previous: GameView, next: GameView) {
  // Ignore presence-only updates and gaps in the sequence of accepted commands.
  if (
    previous.matchId !== next.matchId ||
    previous.ownSeatId !== next.ownSeatId ||
    next.revision !== previous.revision + 1
  )
    return null;

  const entries = next.publicResolutions.filter((entry) => entry.revision === next.revision);
  const newCards = next.ownHand.filter(
    (card) => !previous.ownHand.some((old) => old.id === card.id),
  );
  const damage = entries
    .filter((entry) => entry.kind === 'damage')
    .map((entry) => entry.actorSeatId);
  const shot = entries.some(
    (entry) =>
      entry.kind === 'played' && (entry.card?.kind === 'bang' || entry.card?.kind === 'gatling'),
  );
  const discardChanged = !!next.discardTop && next.discardTop.id !== previous.discardTop?.id;
  const drew = next.drawPileCount < previous.drawPileCount;
  let sound: TableSound | null = null;
  if (damage.length) sound = 'damage';
  else if (shot) sound = 'shot';
  else if (entries.some((entry) => entry.kind === 'healed')) sound = 'heal';
  else if (drew || newCards.length || discardChanged || entries.some((entry) => entry.card))
    sound = 'card';
  return { sound, newCards, damage, discardChanged, drew };
}

/** Short, locally synthesized effects. No media requests during a turn. */
export function playTableSound(context: AudioContext, cue: TableSound) {
  if (context.state !== 'running') return;
  const start = context.currentTime;
  const duration = cue === 'card' ? 0.11 : 0.23;
  const gain = context.createGain();
  gain.gain.setValueAtTime(0.001, start);
  gain.gain.exponentialRampToValueAtTime(0.14, start + 0.006);
  gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
  gain.connect(context.destination);
  if (cue === 'card' || cue === 'shot') {
    const noise = context.createBuffer(
      1,
      Math.ceil(context.sampleRate * duration),
      context.sampleRate,
    );
    const samples = noise.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
    const source = context.createBufferSource();
    source.buffer = noise;
    const filter = context.createBiquadFilter();
    filter.type = cue === 'card' ? 'bandpass' : 'lowpass';
    filter.frequency.setValueAtTime(cue === 'card' ? 3200 : 2100, start);
    filter.frequency.exponentialRampToValueAtTime(cue === 'card' ? 1550 : 100, start + duration);
    source.connect(filter).connect(gain);
    source.start(start);
  } else {
    const tone = context.createOscillator();
    tone.type = 'triangle';
    tone.frequency.setValueAtTime(cue === 'heal' ? 392 : 150, start);
    tone.frequency.exponentialRampToValueAtTime(cue === 'heal' ? 587 : 52, start + duration);
    tone.connect(gain);
    tone.start(start);
    tone.stop(start + duration);
  }
}
