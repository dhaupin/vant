/**
 * src/components/Neurons.jsx (vant-home)
 * ======================================
 * The live hero background: a three.js neuronal mycelium, reworked from
 * scratch in place of the retired hand-set constellation SVG. Neurons sit
 * on a quiet plane joined to their nearest neighbours by faint stalks; a
 * random neuron spikes every 3-5 seconds and the wavefront ripples out
 * through the neighbourhood, each reached node flashing amber for a beat,
 * with a small 'mem learned' tag floating up from where the spike started.
 * Marketing that is also the shape of the product: every spike is a lesson
 * landing in the brain.
 *
 * Practical notes:
 * - Light touch on purpose: a transparent canvas over the page's own
 *   background (light by default), resting green strokes at low opacity,
 *   amber reserved for spikes. Both themes keep their palette.
 * - Pause when the tab is hidden or the hero is off-screen; dispose every
 *   GPU resource on unmount; pixel ratio capped at 2; resize rebuilds are
 *   debounced.
 * - prefers-reduced-motion keeps the connectome but drops the idle drift,
 *   and the stylesheet's --fx dial dims the whole layer.
 */

import React, { useEffect, useRef } from 'react'

export default function Neurons () {
    const canvasRef = useRef(null)

    useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas || typeof window === 'undefined') return

        // three.js is the bulk of the client bundle and only this hero uses
        // it, so the scene (and three) ride their own chunk, fetched when the
        // hero mounts. A failed chunk fetch leaves the canvas blank.
        let teardown = null
        let cancelled = false
        import('./neurons-scene.js').then((scene) => {
            if (!cancelled) teardown = scene.startNeurons(canvas)
        }, () => {})

        return () => {
            cancelled = true
            if (teardown) teardown()
        }
    }, [])

    return <canvas ref={canvasRef} aria-hidden="true" />
}
