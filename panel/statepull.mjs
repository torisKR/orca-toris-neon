/**
 * Neon's state as the worker pushes it. Orca drops a panel message over 256 KiB, so a bigger state
 * arrives as { tooLarge: true } and is read back instead: one read at a time, then a pause, however
 * many notices a busy run sends meanwhile.
 */
const PAUSE_MS = 1000;

export function followState({ read, accept, wait = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS)) }) {
  let wanted = false, reading = false;
  const pull = async () => {
    wanted = true;
    if (reading) return;
    reading = true;
    while (wanted) {
      wanted = false;
      try { accept(await read()); }
      catch (error) { console.warn('Toris Neon: 최신 상태를 다시 읽지 못했습니다.', error); }
      await wait();
    }
    reading = false;
  };
  return (state) => state?.tooLarge ? void pull() : accept(state);
}
