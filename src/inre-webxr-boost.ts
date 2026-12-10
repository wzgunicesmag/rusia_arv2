/*
 * Optimizador WebXR (Meta Quest 3) y manipulación espacial generado por INRE.
 */

import * as ecs from '@8thwall/ecs'

// ---------------------------------------------------------------------------
// 1. Raycast ultrarrápido por BoundingBox para mallas densas (> 500 triángulos)
// ---------------------------------------------------------------------------

const MAX_TRIANGLES_EXACT = 500

const instalarRaycastRapido = () => {
  const T = (window as unknown as {THREE?: any}).THREE
  if (!T || !T.Mesh || !T.Mesh.prototype || T.Mesh.prototype.__inreFastRaycast) {
    return Boolean(T && T.Mesh && T.Mesh.prototype && T.Mesh.prototype.__inreFastRaycast)
  }

  const originalRaycast = T.Mesh.prototype.raycast
  const invMatrix = new T.Matrix4()
  const localRay = new T.Ray()
  const hitPoint = new T.Vector3()
  const worldHit = new T.Vector3()

  T.Mesh.prototype.raycast = function inreFastRaycast(raycaster: any, intersects: any[]) {
    const geom = this.geometry
    if (!geom || !this.material) {
      return originalRaycast.call(this, raycaster, intersects)
    }

    const triCount = geom.index
      ? geom.index.count / 3
      : (geom.attributes && geom.attributes.position ? geom.attributes.position.count / 3 : 0)

    if (triCount <= MAX_TRIANGLES_EXACT) {
      return originalRaycast.call(this, raycaster, intersects)
    }

    if (geom.boundingSphere === null) {
      geom.computeBoundingSphere()
    }
    if (geom.boundingSphere === null) {
      return
    }

    if (geom.boundingBox === null) {
      geom.computeBoundingBox()
    }
    if (geom.boundingBox === null) {
      return
    }

    invMatrix.copy(this.matrixWorld).invert()
    localRay.copy(raycaster.ray).applyMatrix4(invMatrix)

    if (localRay.intersectBox(geom.boundingBox, hitPoint) === null) {
      return
    }

    worldHit.copy(hitPoint).applyMatrix4(this.matrixWorld)
    const distance = raycaster.ray.origin.distanceTo(worldHit)
    if (distance < raycaster.near || distance > raycaster.far) {
      return
    }

    intersects.push({
      distance,
      point: worldHit.clone(),
      object: this,
    })
  }

  T.Mesh.prototype.__inreFastRaycast = true
  return true
}

if (!instalarRaycastRapido()) {
  let intentos = 0
  const timer = window.setInterval(() => {
    intentos += 1
    if (instalarRaycastRapido() || intentos >= 60) {
      window.clearInterval(timer)
    }
  }, 250)
}

// ---------------------------------------------------------------------------
// 2. Componente `inre-manipulacion-xr` (rotar, escalar, auto-girar, billboard)
// ---------------------------------------------------------------------------

interface ManipState {
  dragging: boolean
  activeTouchId: number | null
  lastX: number
  lastY: number
  pinching: boolean
  lastPinchDist: number
  baseScale: [number, number, number]
  scaleFactor: number
  yaw: number
  pitch: number
  initialized: boolean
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
      activeTouchId: null,
      lastX: 0,
      lastY: 0,
      pinching: false,
      lastPinchDist: 0,
      baseScale: [1, 1, 1],
      scaleFactor: 1,
      yaw: 0,
      pitch: 0,
      initialized: false,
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
      st.activeTouchId = typeof data.id === 'number' ? data.id : null
      st.lastX = data.position?.x ?? 0
      st.lastY = data.position?.y ?? 0
    }

    const onMove = (event: any) => {
      if (!st.dragging || !component.schema.rotarArrastre) return
      const data = event?.data
      if (!data) return
      if (st.activeTouchId !== null && typeof data.id === 'number' && data.id !== st.activeTouchId) {
        return
      }
      const x = data.position?.x ?? st.lastX
      const y = data.position?.y ?? st.lastY
      const dx = x - st.lastX
      const dy = y - st.lastY
      st.lastX = x
      st.lastY = y

      st.yaw += dx * 5.0
      st.pitch = Math.max(-1.1, Math.min(1.1, st.pitch + dy * 3.0))
      const q = quatFromEulerYX(st.yaw, st.pitch)
      ecs.Quaternion.set(world, component.eid, q)
    }

    const onEnd = (event: any) => {
      const data = event?.data
      if (st.activeTouchId !== null && typeof data?.id === 'number' && data.id !== st.activeTouchId) {
        return
      }
      st.dragging = false
      st.activeTouchId = null
    }

    world.events.addListener(component.eid, ecs.input.SCREEN_TOUCH_START, onStart)
    world.events.addListener(world.events.globalId, ecs.input.SCREEN_TOUCH_MOVE, onMove)
    world.events.addListener(world.events.globalId, ecs.input.SCREEN_TOUCH_END, onEnd)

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
      world.events.removeListener(world.events.globalId, ecs.input.SCREEN_TOUCH_MOVE, onMove)
      world.events.removeListener(world.events.globalId, ecs.input.SCREEN_TOUCH_END, onEnd)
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

    if (component.schema.mirarCamara && !st.dragging) {
      const camObj = (world as any).three?.activeCamera
      const obj3d = (world as any).three?.entityToObject?.get(component.eid)
      if (camObj && obj3d) {
        const T = (window as unknown as {THREE?: any}).THREE
        if (T) {
          const camPos = new T.Vector3()
          const objPos = new T.Vector3()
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
      if (!st.initialized) {
        st.initialized = true
        try {
          const q = ecs.Quaternion.get(world, component.eid)
          st.yaw = eulerYFromQuat(q)
          st.pitch = eulerXFromQuat(q)
        } catch {}
      }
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
