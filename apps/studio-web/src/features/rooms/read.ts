import { useEffect, useState } from "react";

/** The caller memoizes its loader. Late responses cannot replace a new selection. */
export function useRoomRead<T>(load: () => Promise<T>) {
  const [state, setState] = useState<{ value: T | null; error: string | null }>({ value: null, error: null });
  useEffect(() => {
    let current = true;
    setState({ value: null, error: null });
    void load().then(value => { if (current) setState({ value, error: null }); }, error => { if (current) setState({ value: null, error: error instanceof Error ? error.message : String(error) }); });
    return () => { current = false; };
  }, [load]);
  return state;
}
