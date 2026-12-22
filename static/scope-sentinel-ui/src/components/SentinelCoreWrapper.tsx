/**
 * React wrapper for the Three.js Sentinel Core.
 * Handles mounting, unmounting, resize, and node selection events.
 *
 * Falls back to an SVG/DOM representation when WebGL 2 cannot be initialized.
 * The fallback never implies production verification was performed.
 */
import { useEffect, useRef, useCallback, useState } from 'react';
import { SentinelCore } from '../three/SentinelCore';
import { SentinelFallback } from '../components/SentinelFallback';
import type { NodeId } from '../three/SentinelCore';

interface SentinelCoreWrapperProps {
  onNodeSelect?: (id: NodeId) => void;
  className?: string;
}

export function SentinelCoreWrapper({ onNodeSelect, className }: SentinelCoreWrapperProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const coreRef = useRef<SentinelCore | null>(null);
  const [webglAvailable, setWebglAvailable] = useState<boolean | null>(null);

  const handleNodeSelect = useCallback(
    (id: NodeId) => {
      onNodeSelect?.(id);
    },
    [onNodeSelect]
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let core: SentinelCore | null = null;
    try {
      // With no consumer for node selection the scene is purely decorative:
      // no focus stop, no keyboard handlers and no AT exposure.
      core = new SentinelCore(container, onNodeSelect ? handleNodeSelect : undefined);
      coreRef.current = core;
      setWebglAvailable(core.isWebGLAvailable());
      core.start();
    } catch {
      setWebglAvailable(false);
    }

    return () => {
      if (core) {
        core.dispose();
        coreRef.current = null;
      }
    };
  }, [handleNodeSelect]);

  if (webglAvailable === false) {
    return <SentinelFallback />;
  }

  return (
    <div
      ref={containerRef}
      aria-hidden={onNodeSelect ? undefined : true}
      className={`engine-stage relative flex-1 min-h-[400px] max-h-[430px] flex items-center justify-center p-gutter-md overflow-hidden ${className ?? ''}`}
    />
  );
}
