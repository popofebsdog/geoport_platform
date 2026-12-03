import L from 'leaflet'

export function createPublicationRasterLayer(bounds, loadTile, signal, onError) {
  const Raster = L.GridLayer.extend({
    createTile(coords, done) {
      const tile = document.createElement('img')
      tile.alt = ''; tile.setAttribute('role', 'presentation')
      tile.request = new AbortController()
      const abort = () => tile.request.abort()
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      loadTile(coords, tile.request.signal).then(blob => {
        if (tile.request.signal.aborted) return
        const url = URL.createObjectURL(blob); tile.objectUrl = url
        const finish = error => { URL.revokeObjectURL(url); tile.objectUrl = null; done(error, tile) }
        tile.onload = () => finish(null)
        tile.onerror = () => finish(new Error('正射影像圖磚讀取失敗'))
        tile.src = url
      }).catch(error => { if (!tile.request.signal.aborted) done(error, tile) }).finally(() => signal.removeEventListener('abort', abort))
      return tile
    }
  })
  const layer = new Raster({ bounds: [[bounds[1], bounds[0]], [bounds[3], bounds[2]]], maxZoom: 22, opacity: .85 })
  layer.getBounds = () => L.latLngBounds([[bounds[1], bounds[0]], [bounds[3], bounds[2]]])
  layer.on('tileunload', ({ tile }) => { tile.request?.abort(); if (tile.objectUrl) URL.revokeObjectURL(tile.objectUrl) })
  layer.on('tileerror', onError)
  return layer
}
