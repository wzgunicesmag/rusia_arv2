/*
 * Optimizador WebXR (Meta Quest 3) y manipulación espacial generado por INRE.
 */

import * as ecs from '@8thwall/ecs'

// ---------------------------------------------------------------------------
// 1. Raycast ultrarrápido por BoundingBox para Mesh densas y todo SkinnedMesh
// ---------------------------------------------------------------------------

const MAX_TRIANGLES_EXACT = 300
const parcheados = new WeakSet<object>()

const parchearPrototipoRaycast = (proto: any) => {
  if (!proto || typeof proto.raycast !== 'function' || parcheados.has(proto)) {
    return
  }
  const originalRaycast = proto.raycast
  parcheados.add(proto)

  proto.raycast = function inreFastRaycast(raycaster: any, intersects: any[]) {
    const geom = this.geometry
    if (!geom || !this.material) {
      return originalRaycast.call(this, raycaster, intersects)
    }

    const esSkinned = Boolean(this.isSkinnedMesh)
    const triCount = geom.index
      ? geom.index.count / 3
      : (geom.attributes && geom.attributes.position ? geom.attributes.position.count / 3 : 0)

    if (!esSkinned && triCount <= MAX_TRIANGLES_EXACT) {
      return originalRaycast.call(this, raycaster, intersects)
    }

    if (geom.boundingBox === null) {
      geom.computeBoundingBox()
    }
    const box = geom.boundingBox
    if (!box) {
      return
    }

    const mat4Ctor = this.matrixWorld && this.matrixWorld.constructor
    const rayCtor = raycaster.ray && raycaster.ray.constructor
    const vec3Ctor = raycaster.ray && raycaster.ray.origin && raycaster.ray.origin.constructor
    if (!mat4Ctor || !rayCtor || !vec3Ctor) {
      return originalRaycast.call(this, raycaster, intersects)
    }

    const invMatrix = new mat4Ctor().copy(this.matrixWorld).invert()
    const localRay = new rayCtor().copy(raycaster.ray).applyMatrix4(invMatrix)
    const hitPoint = new vec3Ctor()

    if (localRay.intersectBox(box, hitPoint) === null) {
      return
    }

    const worldHit = hitPoint.clone().applyMatrix4(this.matrixWorld)
    const distance = raycaster.ray.origin.distanceTo(worldHit)
    if (distance < raycaster.near || distance > raycaster.far) {
      return
    }

    intersects.push({
      distance,
      point: worldHit,
      object: this,
    })
  }
}

const parchearWindowThree = () => {
  const T = (window as unknown as {THREE?: any}).THREE
  if (!T) return false
  if (T.Mesh && T.Mesh.prototype) parchearPrototipoRaycast(T.Mesh.prototype)
  if (T.SkinnedMesh && T.SkinnedMesh.prototype) parchearPrototipoRaycast(T.SkinnedMesh.prototype)
  return Boolean(T.Mesh)
}

parchearWindowThree()

// Parchea también los prototipos reales de la escena del runtime (aunque THREE sea privado).
const ecsGlobal = (window as unknown as {ecs?: any}).ecs
if (ecsGlobal && typeof ecsGlobal.registerBehavior === 'function') {
  let framesRevision = 0
  ecsGlobal.registerBehavior((world: any) => {
    framesRevision += 1
    // Revisar cada 30 frames (al cargar nuevos GLB/FBX) con coste prácticamente nulo.
    if (framesRevision !== 1 && framesRevision % 30 !== 0) {
      return
    }
    parchearWindowThree()
    const scene = world && world.three && world.three.scene
    if (!scene || typeof scene.traverse !== 'function') {
      return
    }
    scene.traverse((obj: any) => {
      if (obj && (obj.isMesh || obj.isSkinnedMesh)) {
        const proto = Object.getPrototypeOf(obj)
        if (proto && !parcheados.has(proto)) {
          parchearPrototipoRaycast(proto)
        }
      }
    })
  })
}

// ---------------------------------------------------------------------------
// 2. Componente `inre-manipulacion-xr` (Quest 3 mandos + móvil + escritorio)
// ---------------------------------------------------------------------------

interface ManipState {
  dragging: boolean
  activePointerId: number | null
  pinching: boolean
  lastPinchDist: number
  baseScale: [number, number, number]
  scaleFactor: number
  yaw: number
  pitch: number
  initialized: boolean
  xrGrabbing: boolean
  xrGrabHand: number
  xrLastDirX: number
  xrLastDirY: number
}

const estados = new Map<string, ManipState>()

const quatFromEulerYX = (yaw: number, pitch: number) => {
  const cy = Math.cos(yaw * 0.5)
  const sy = Math.sin(yaw * 0.5)
  const cx = Math.cos(pitch * 0.5)
  const sx = Math.sin(pitch * 0.5)
  return {
    x: cy * sx,
    y: sy * cx,
    z: -sy * sx,
    w: cy * cx,
  }
}

const eulerYFromQuat = (q: {x: number, y: number, z: number, w: number}): number => {
  const siny = 2 * (q.w * q.y + q.x * q.z)
  const cosy = 1 - 2 * (q.y * q.y + q.x * q.x)
  return Math.atan2(siny, cosy)
}

const eulerXFromQuat = (q: {x: number, y: number, z: number, w: number}): number => {
  const sinp = Math.max(-1, Math.min(1, 2 * (q.w * q.x - q.y * q.z)))
  return Math.asin(sinp)
}

ecs.registerComponent({
  name: 'inre-manipulacion-xr',
  schema: {
    rotarArrastre: ecs.boolean,
    escalarPellizco: ecs.boolean,
    autoRotar: ecs.boolean,
    mirarCamara: ecs.boolean,
    velocidadGiro: ecs.f32,
  },
  schemaDefaults: {
    rotarArrastre: true,
    escalarPellizco: true,
    autoRotar: false,
    mirarCamara: false,
    velocidadGiro: 0.4,
  },

  add: (world, component) => {
    const key = String(component.eid)
    const st: ManipState = {
      dragging: false,
      activePointerId: null,
      pinching: false,
      lastPinchDist: 0,
      baseScale: [1, 1, 1],
      scaleFactor: 1,
      yaw: 0,
      pitch: 0,
      initialized: false,
      xrGrabbing: false,
      xrGrabHand: -1,
      xrLastDirX: 0,
      xrLastDirY: 0,
    }
    estados.set(key, st)

    const initPose = () => {
      if (st.initialized) return
      st.initialized = true
      try {
        const s = ecs.Scale.get(world, component.eid)
        st.baseScale = [s.x || 1, s.y || 1, s.z || 1]
      } catch {}
      try {
        const q = ecs.Quaternion.get(world, component.eid)
        st.yaw = eulerYFromQuat(q)
        st.pitch = eulerXFromQuat(q)
      } catch {}
    }

    const onStart = (event: any) => {
      if (!component.schema.rotarArrastre) return
      initPose()
      const data = event?.data
      if (!data) return
      st.dragging = true
      st.activePointerId = typeof data.pointerId === 'number' ? data.pointerId : null
    }

    const onMove = (event: any) => {
      if (!st.dragging || !component.schema.rotarArrastre) return
      const data = event?.data
      if (!data) return
      if (st.activePointerId !== null && typeof data.pointerId === 'number' && data.pointerId !== st.activePointerId) {
        return
      }
      const dx = data.change?.x ?? 0
      const dy = data.change?.y ?? 0
      if (dx === 0 && dy === 0) return

      st.yaw += dx * 5.0
      st.pitch = Math.max(-1.1, Math.min(1.1, st.pitch + dy * 3.0))
      ecs.Quaternion.set(world, component.eid, quatFromEulerYX(st.yaw, st.pitch))
    }

    const onEnd = (event: any) => {
      const data = event?.data
      if (st.activePointerId !== null && typeof data?.pointerId === 'number' && data.pointerId !== st.activePointerId) {
        return
      }
      st.dragging = false
      st.activePointerId = null
    }

    // pointer-events.ts despacha MOVE y END al target (component.eid) cuando empezó sobre el objeto.
    world.events.addListener(component.eid, ecs.input.SCREEN_TOUCH_START, onStart)
    world.events.addListener(component.eid, ecs.input.SCREEN_TOUCH_MOVE, onMove)
    world.events.addListener(component.eid, ecs.input.SCREEN_TOUCH_END, onEnd)

    // Pellizco en móvil (2 dedos) y rueda del ratón en escritorio para escalar
    const onTouchMoveDom = (e: TouchEvent) => {
      if (!component.schema.escalarPellizco || e.touches.length !== 2) {
        st.pinching = false
        return
      }
      initPose()
      const dx = e.touches[0].clientX - e.touches[1].clientX
      const dy = e.touches[0].clientY - e.touches[1].clientY
      const dist = Math.hypot(dx, dy)
      if (!st.pinching) {
        st.pinching = true
        st.lastPinchDist = dist
        return
      }
      if (st.lastPinchDist > 10) {
        const ratio = dist / st.lastPinchDist
        st.scaleFactor = Math.max(0.2, Math.min(4.0, st.scaleFactor * ratio))
        ecs.Scale.set(world, component.eid, {
          x: st.baseScale[0] * st.scaleFactor,
          y: st.baseScale[1] * st.scaleFactor,
          z: st.baseScale[2] * st.scaleFactor,
        })
      }
      st.lastPinchDist = dist
    }

    const onTouchEndDom = () => {
      st.pinching = false
    }

    const onWheelDom = (e: WheelEvent) => {
      if (!component.schema.escalarPellizco) return
      initPose()
      const factor = e.deltaY < 0 ? 1.08 : 0.92
      st.scaleFactor = Math.max(0.2, Math.min(4.0, st.scaleFactor * factor))
      ecs.Scale.set(world, component.eid, {
        x: st.baseScale[0] * st.scaleFactor,
        y: st.baseScale[1] * st.scaleFactor,
        z: st.baseScale[2] * st.scaleFactor,
      })
    }

    window.addEventListener('touchmove', onTouchMoveDom, {passive: true})
    window.addEventListener('touchend', onTouchEndDom, {passive: true})
    window.addEventListener('wheel', onWheelDom, {passive: true})

    ;(component as any).__inreCleanup = () => {
      world.events.removeListener(component.eid, ecs.input.SCREEN_TOUCH_START, onStart)
      world.events.removeListener(component.eid, ecs.input.SCREEN_TOUCH_MOVE, onMove)
      world.events.removeListener(component.eid, ecs.input.SCREEN_TOUCH_END, onEnd)
      window.removeEventListener('touchmove', onTouchMoveDom)
      window.removeEventListener('touchend', onTouchEndDom)
      window.removeEventListener('wheel', onWheelDom)
      estados.delete(key)
    }
  },

  tick: (world, component) => {
    const st = estados.get(String(component.eid))
    if (!st) return

    const dt = Math.min(0.1, (world.time?.delta ?? 16.6) / 1000)

    const initPose = () => {
      if (st.initialized) return
      st.initialized = true
      try {
        const s = ecs.Scale.get(world, component.eid)
        st.baseScale = [s.x || 1, s.y || 1, s.z || 1]
      } catch {}
      try {
        const q = ecs.Quaternion.get(world, component.eid)
        st.yaw = eulerYFromQuat(q)
        st.pitch = eulerXFromQuat(q)
      } catch {}
    }

    // --- Control directo con mandos Meta Quest 3 (joysticks + gatillo en WebXR) ---
    const renderer = (world as any).three?.renderer
    const xrSession = renderer?.xr?.isPresenting ? renderer.xr.getSession?.() : null
    if (xrSession && xrSession.inputSources) {
      let rotatedOrScaled = false
      for (const src of xrSession.inputSources) {
        const gp = src.gamepad
        if (!gp) continue

        // Joystick (axes[2] = X, axes[3] = Y en mandos Oculus/Meta Touch)
        const axX = gp.axes && gp.axes.length >= 4 ? gp.axes[2] : (gp.axes?.[0] ?? 0)
        const axY = gp.axes && gp.axes.length >= 4 ? gp.axes[3] : (gp.axes?.[1] ?? 0)

        if (component.schema.rotarArrastre && Math.abs(axX) > 0.15) {
          initPose()
          st.yaw += axX * 2.4 * dt
          ecs.Quaternion.set(world, component.eid, quatFromEulerYX(st.yaw, st.pitch))
          rotatedOrScaled = true
        }

        if (component.schema.escalarPellizco && Math.abs(axY) > 0.15) {
          initPose()
          const deltaScale = 1 - axY * 1.1 * dt
          st.scaleFactor = Math.max(0.2, Math.min(4.0, st.scaleFactor * deltaScale))
          ecs.Scale.set(world, component.eid, {
            x: st.baseScale[0] * st.scaleFactor,
            y: st.baseScale[1] * st.scaleFactor,
            z: st.baseScale[2] * st.scaleFactor,
          })
          rotatedOrScaled = true
        }

        // Botón gatillo (buttons[0]) o grip (buttons[1]) pulsado -> rotar con movimiento del mando
        const triggerPressed = Boolean(gp.buttons?.[0]?.pressed || gp.buttons?.[1]?.pressed)
        if (component.schema.rotarArrastre && triggerPressed) {
          const ctrlIdx = src.handedness === 'left' ? 0 : 1
          const ctrl = renderer.xr.getController?.(ctrlIdx)
          if (ctrl && ctrl.matrixWorld) {
            const e = ctrl.matrixWorld.elements
            // Dirección -Z del mando en mundo
            const dirX = -e[8]
            const dirY = -e[9]
            if (!st.xrGrabbing || st.xrGrabHand !== ctrlIdx) {
              initPose()
              st.xrGrabbing = true
              st.xrGrabHand = ctrlIdx
              st.xrLastDirX = dirX
              st.xrLastDirY = dirY
            } else {
              const dx = dirX - st.xrLastDirX
              const dy = dirY - st.xrLastDirY
              st.xrLastDirX = dirX
              st.xrLastDirY = dirY
              if (Math.abs(dx) > 0.0005 || Math.abs(dy) > 0.0005) {
                st.yaw += dx * 4.5
                st.pitch = Math.max(-1.1, Math.min(1.1, st.pitch - dy * 2.5))
                ecs.Quaternion.set(world, component.eid, quatFromEulerYX(st.yaw, st.pitch))
                rotatedOrScaled = true
              }
            }
          }
        } else if (st.xrGrabbing && st.xrGrabHand === (src.handedness === 'left' ? 0 : 1)) {
          st.xrGrabbing = false
          st.xrGrabHand = -1
        }
      }
      if (rotatedOrScaled) {
        return
      }
    } else if (st.xrGrabbing) {
      st.xrGrabbing = false
      st.xrGrabHand = -1
    }

    if (component.schema.mirarCamara && !st.dragging) {
      const camObj = (world as any).three?.activeCamera
      const obj3d = (world as any).three?.entityToObject?.get(component.eid)
      if (camObj && obj3d) {
        const vec3Ctor = camObj.position && camObj.position.constructor
        if (vec3Ctor) {
          const camPos = new vec3Ctor()
          const objPos = new vec3Ctor()
          camObj.getWorldPosition(camPos)
          obj3d.getWorldPosition(objPos)
          const dx = camPos.x - objPos.x
          const dz = camPos.z - objPos.z
          if (dx * dx + dz * dz > 0.0001) {
            const yaw = Math.atan2(dx, dz)
            st.yaw = yaw
            ecs.Quaternion.set(world, component.eid, quatFromEulerYX(yaw, 0))
          }
        }
      }
      return
    }

    if (component.schema.autoRotar && !st.dragging) {
      initPose()
      const speed = Number(component.schema.velocidadGiro) || 0.4
      st.yaw += speed * dt
      ecs.Quaternion.set(world, component.eid, quatFromEulerYX(st.yaw, st.pitch))
    }
  },

  remove: (_world, component) => {
    const cleanup = (component as any).__inreCleanup
    if (typeof cleanup === 'function') {
      cleanup()
    }
  },
})
