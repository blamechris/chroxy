import { act, type ReactTestRenderer } from 'react-test-renderer';

/**
 * Drive the host View's real Pressability responder handlers (grant/release)
 * so Pressable's own long-press timer and press suppression run for real.
 */
export function realTouch(host: ReactTestRenderer['root']) {
  let active = false;
  const evt = () => ({
    persist: () => {},
    // Pressability stores event.currentTarget as the responder and measures it.
    currentTarget: { measure: (cb: (...a: number[]) => void) => cb(0, 0, 40, 40, 100, 400) },
    target: {},
    timeStamp: Date.now(),
    nativeEvent: { pageX: 0, pageY: 0, locationX: 0, locationY: 0, timestamp: Date.now(), touches: [] },
  });
  return {
    start: () => act(() => {
      // The responder system only grants when the view agrees to respond
      // (Pressability returns false while disabled).
      if (host.props.onStartShouldSetResponder?.() === false) return;
      host.props.onResponderGrant?.(evt());
      active = true;
    }),
    end: () => act(() => {
      if (!active) return;
      active = false;
      host.props.onResponderRelease?.(evt());
    }),
  };
}
