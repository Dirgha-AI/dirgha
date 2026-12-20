/**
 * Motion context — lets components disable decorative animation when the
 * user prefers reduced motion or `animations: false` is configured.
 */

import * as React from "react";

export interface MotionValue {
  animations: boolean;
}

export const MotionContext = React.createContext<MotionValue>({
  animations: true,
});

export interface MotionProviderProps {
  animations: boolean;
  children: React.ReactNode;
}

export function MotionProvider({
  animations,
  children,
}: MotionProviderProps): React.ReactElement {
  const value = React.useMemo(() => ({ animations }), [animations]);
  return (
    <MotionContext.Provider value={value}>{children}</MotionContext.Provider>
  );
}

export function useAnimations(): boolean {
  return React.useContext(MotionContext).animations;
}
