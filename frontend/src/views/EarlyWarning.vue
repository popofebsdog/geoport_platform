<template>
  <div class="ew-root" :class="isDarkMode ? 'ew-dark' : 'ew-light'">

    <!-- ① RegionSelector（自然高度）-->
    <div class="ew-region flex items-stretch gap-0">
      <RegionSelector
        ref="regionSelector"
        v-model="selectedRegionId"
        :show-create-button="canEdit"
        class="flex-1 min-w-0"
        @region-changed="handleRegionChanged"
        @regions-loaded="handleRegionsLoaded"
        @create="handleCreateRegionProject"
        @edit="handleEditRegionProject"
        @delete="handleRegionDeleted"
      />
      <!-- 管理後台按鈕：與 RegionSelector 同高同底線 -->
      <div v-if="selectedRegionId" class="flex flex-col flex-shrink-0 ml-2 mb-3">
        <div class="h-10 flex items-center">
          <ProjectPublicationActions :key="selectedRegionId" kind="warning" :project-id="selectedRegionId" :project-name="currentRegionName" :allow-share="canEdit" :is-dark-mode="isDarkMode" />
          <button
            v-if="canEdit"
            @click="showManagePanel = true"
            class="px-3 py-1.5 text-xs font-semibold border rounded transition-colors whitespace-nowrap"
            :class="isDarkMode
              ? 'border-slate-700 text-slate-400 hover:border-slate-500 hover:text-white'
              : 'border-gray-300 text-brand hover:border-brand hover:bg-brand-light'"
          >
            ⚙ 管理
          </button>
        </div>
        <div class="mt-0 border-b transition-colors"
             :class="isDarkMode ? 'border-slate-800' : 'border-gray-200'"></div>
      </div>
    </div>

    <!-- ② 主工作區：異常優先、空間定位、快速下鑽 -->
    <div class="ew-workspace">
      <section class="ew-main">
        <div class="ew-command-bar" :class="[`is-${overallRiskLevel}`, { 'is-dark': isDarkMode }]">
          <div class="risk-led"></div>
          <div class="risk-copy">
            <span>{{ overallRiskLabel }}</span>
            <strong>{{ currentRegionName }}</strong>
          </div>
          <div class="risk-facts">
            <span>最高告警 {{ highestAlertLabel }}</span>
            <span>{{ currentAlertLights.length }} 處燈號</span>
            <span>最後更新 {{ lastKnownUpdate }}</span>
          </div>
        </div>

        <div class="ew-priority-grid">
          <div
            v-for="item in priorityCards"
            :key="item.label"
            class="priority-card"
            :class="[`is-${item.level}`, { 'is-dark': isDarkMode }]"
          >
            <span>{{ item.label }}</span>
            <strong>{{ item.value }}</strong>
            <small>{{ item.hint }}</small>
          </div>
        </div>

        <section ref="monitorMapSection" class="ew-map ew-map-main" tabindex="-1" aria-label="監測圖面">
          <div class="ew-map-title" :class="isDarkMode ? 'is-dark' : ''">
            <span>GIS 風險定位</span>
            <small>{{ currentRegionName }}</small>
          </div>

          <div
            v-if="selectedRegionCode"
            class="ew-map-ops"
            :class="isDarkMode ? 'is-dark' : ''"
          >
            <div class="map-tool-row">
              <button
                type="button"
                class="map-tool is-light-status"
                :class="{ 'is-active': showAlertLightStatusPanel }"
                @click="toggleAlertLightPanel"
                title="告警燈號狀態"
              >
                <span class="tool-label">燈號</span>
                <span class="light-counts" role="img" :aria-label="mapLightSummaryLabel">
                  <span class="light-count is-red">{{ mapLightSummary.red }}</span>
                  <span class="light-count is-yellow">{{ mapLightSummary.yellow }}</span>
                  <span class="light-count is-green">{{ mapLightSummary.green }}</span>
                </span>
              </button>

              <button
                type="button"
                class="map-tool"
                :class="{ 'is-active': showMileageLabels }"
                @click="toggleMileageLabels"
                title="里程標籤"
              >
                <span class="tool-label">里程</span>
                <strong>{{ showMileageLabels ? 'ON' : 'OFF' }}</strong>
              </button>

              <button
                v-if="heatmapToolAvailable"
                type="button"
                class="map-tool"
                :class="{ 'is-active': showDisasterHeatmap, 'is-loading': isLoadingHeatmap }"
                @click="toggleDisasterHeatmap"
                title="熱點圖層"
              >
                <span class="tool-label">熱點</span>
                <strong>{{ isLoadingHeatmap ? '載入' : (showDisasterHeatmap ? 'ON' : 'OFF') }}</strong>
              </button>

              <button
                v-if="radarToolAvailable"
                type="button"
                class="map-tool"
                :class="{ 'is-active': showRadar }"
                @click="toggleRadar"
                title="空中雷達"
              >
                <span class="tool-label">雷達</span>
                <strong>{{ showRadar ? 'ON' : 'OFF' }}</strong>
              </button>
            </div>

            <div v-if="showAlertLightStatusPanel" class="map-light-strip">
              <button
                v-for="light in visibleAlertLights"
                :key="light.id || light.name || `${light.latitude}-${light.longitude}`"
                type="button"
                class="light-chip"
                :class="`is-${alertLightVisual(light).currentLevel}`"
                @click="handleAlertLightClick(light)"
                :title="light.name || light.location_name || '告警燈號'"
              >
                <span class="light-dot"></span>
                <span>{{ light.name || light.location_name || '未命名燈號' }}</span>
              </button>
              <span v-if="currentAlertLights.length > visibleAlertLights.length" class="light-more">
                +{{ currentAlertLights.length - visibleAlertLights.length }}
              </span>
              <span v-if="currentAlertLights.length === 0" class="light-empty">尚無燈號</span>
            </div>
          </div>
          <p v-if="warningManagementEnabled && managedLayerError" class="warning-layer-error" role="alert">{{ managedLayerError }}</p>

          <div class="ew-map-pad w-full h-full p-1.5"
               :class="isDarkMode ? 'bg-slate-900' : 'bg-slate-50'">
            <div class="ew-map-frame w-full h-full overflow-hidden rounded"
                 :class="isDarkMode ? 'bg-slate-900' : 'bg-white'">
              <ProjectMap 
                ref="projectMap"
                :project="mockParentProject"
                :is-dark-mode="isDarkMode"
                :loaded-geojson-layers="loadedGeojsonLayers"
                :layer-visibility="layerVisibility"
                :current-base-map="currentBaseMap"
                :highway-mileage-visible="highwayMileageVisible"
                :mileage-label-visible="showMileageLabels"
                :mileage-geo-json="currentRoadGeoJSON"
                @map-ready="onMapReady"
                @toggle-highway-mileage="toggleHighwayMileage"
                @toggle-mileage-label="toggleMileageLabels"
              />
              <InSARLayer
                v-if="!warningManagementEnabled && $refs.projectMap && $refs.projectMap.map && monitoringLayers.insar"
                :map="$refs.projectMap.map"
                :is-active="showRadar"
                :data-path="monitoringLayers.insar?.fileUrl"
                :show-legend="true"
                :sidebar-expanded="false"
              />
              <InSARLayer v-if="warningManagementEnabled" ref="managedInSAR" :is-active="false" :show-legend="false" />
            </div>
          </div>
        </section>

      </section>

      <aside class="ew-chart-rail" :class="isDarkMode ? 'is-dark' : ''">
        <div class="ew-dashboard-title" :class="isDarkMode ? 'is-dark' : ''">
          <span>即時監測圖表</span>
          <small>{{ selectedRegionCode ? currentRegionName : '請先選擇監測地區' }}</small>
        </div>
        <div class="early-warning-card h-full">
          <div v-if="!selectedRegionCode" class="chart-empty-state">
            <span>-</span>
            <p>請先從上方選擇監測地區，即可顯示微地動、雨量與強地動圖表</p>
          </div>
          <ChartDataPanel
            v-else
            variant="full"
            :region-code="selectedRegionCode"
            :region-id="selectedRegionId"
            :region-name="currentRegionName"
            :managed-monitoring="warningManagementEnabled"
            :management-revision="managementRevision"
            :external-light-id="damanAlertLight?.light_id || ''"
            :external-light-mileage="damanAlertLight?.mileage || ''"
            :can-locate-external-light="alertLightMarkers.some(({ data }) => data.light_id === damanAlertLight?.light_id)"
            ref="chartDataPanel"
            @status-summary-changed="handleMonitorStatusChanged"
            @locate-external-light="locateDamanLight"
            @external-light-reading-changed="handleDamanLightReading"
          />
        </div>
      </aside>
    </div>
        
    <!-- 建立地區專案模態框 -->
    <Teleport to="body">
      <Transition name="modal">
        <div
          v-if="showCreateRegionProject"
          class="fixed inset-0 z-[9999] flex items-center justify-center p-4"
          @click.self="showCreateRegionProject = false"
        >
          <!-- 霧面背景 -->
          <div class="absolute inset-0 bg-black/50 dark:bg-black/70 backdrop-blur-sm"></div>
          
          <!-- 模態框內容 -->
          <div class="relative bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-4xl w-full h-[900px] z-10 flex flex-col">
            <div class="sticky top-0 bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-6 py-4 flex items-center justify-between z-20">
              <h2 class="text-xl font-semibold text-gray-900 dark:text-gray-100">建立地區專案</h2>
                      <button 
                @click="showCreateRegionProject = false"
                class="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
                      >
            <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path>
            </svg>
                      </button>
                    </div>
            <div class="p-6 flex-1 overflow-hidden">
              <CreateRegionProject
                @success="handleRegionProjectCreated"
                @cancel="showCreateRegionProject = false"
                @road-section-selected="handleRoadSectionSelected"
                @work-section-selected="handleWorkSectionSelected"
              />
                  </div>
                    </div>
                    </div>
      </Transition>
    </Teleport>
    
    <!-- 編輯地區專案模態框 -->
    <Teleport to="body">
      <Transition name="modal">
        <div
          v-if="showEditRegionProject"
          class="fixed inset-0 z-[9999] flex items-center justify-center p-4"
          @click.self="showEditRegionProject = false"
        >
          <!-- 霧面背景 -->
          <div class="absolute inset-0 bg-black/50 dark:bg-black/70 backdrop-blur-sm"></div>
          
          <!-- 模態框內容 -->
          <div class="relative bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-4xl w-full h-[900px] z-10 flex flex-col">
            <div class="sticky top-0 bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-6 py-4 flex items-center justify-between z-20">
              <h2 class="text-xl font-semibold text-gray-900 dark:text-gray-100">編輯地區專案</h2>
                      <button 
                @click="showEditRegionProject = false"
                class="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
                      >
            <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path>
            </svg>
                      </button>
                    </div>
            <div class="p-6 flex-1 overflow-hidden">
              <CreateRegionProject
                :edit-mode="true"
                :edit-data="editingRegion"
                @success="handleRegionProjectUpdated"
                @cancel="showEditRegionProject = false"
                @road-section-selected="handleRoadSectionSelected"
                @work-section-selected="handleWorkSectionSelected"
            />
          </div>
        </div>
      </div>
      </Transition>
    </Teleport>
    
    <!-- 顏色選擇器模態框 -->
    <Teleport to="body">
      <Transition name="modal">
        <div
          v-if="showColorPicker"
          class="fixed inset-0 z-[10000] flex items-center justify-center p-4"
          @click.self="handleColorPickerClose"
        >
          <!-- 霧面背景 -->
          <div class="absolute inset-0 bg-black/50 dark:bg-black/70 backdrop-blur-sm"></div>
          
          <!-- 顏色選擇器內容 -->
          <div class="relative bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-sm w-full z-10 p-6">
        <div class="flex items-center justify-between mb-4">
              <h3 class="text-lg font-semibold text-gray-900 dark:text-gray-100">設定風險燈號</h3>
            <button 
              @click="handleColorPickerClose"
              class="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
            >
            <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path>
            </svg>
          </button>
        </div>
        
            <div v-if="selectedPoint" class="mb-4 text-sm text-gray-600 dark:text-gray-400">
              <p>路線: {{ selectedPoint.roadSection || '-' }}</p>
              <p>里程數: {{ selectedPoint.mileage || '-' }}</p>
          </div>
          
            <div class="grid grid-cols-3 gap-4">
                    <button 
                @click="setPointColor('red')"
                class="flex flex-col items-center justify-center p-6 rounded-lg border-2 transition-all hover:scale-105"
                :class="selectedPoint && getPointColor(selectedPoint.longitude, selectedPoint.latitude) === 'red' 
                  ? 'border-red-500 bg-red-50 dark:bg-red-900/20' 
                  : 'border-gray-200 dark:border-gray-700 hover:border-red-300'"
              >
                <div class="w-12 h-12 rounded-full bg-red-500 mb-2 shadow-lg"></div>
                <span class="text-sm font-medium text-gray-700 dark:text-gray-300">紅燈</span>
                <span class="text-xs text-gray-500 dark:text-gray-400 mt-1">高風險</span>
                    </button>
              
            <button 
                @click="setPointColor('yellow')"
                class="flex flex-col items-center justify-center p-6 rounded-lg border-2 transition-all hover:scale-105"
                :class="selectedPoint && getPointColor(selectedPoint.longitude, selectedPoint.latitude) === 'yellow' 
                  ? 'border-yellow-500 bg-yellow-50 dark:bg-yellow-900/20' 
                  : 'border-gray-200 dark:border-gray-700 hover:border-yellow-300'"
              >
                <div class="w-12 h-12 rounded-full bg-yellow-500 mb-2 shadow-lg"></div>
                <span class="text-sm font-medium text-gray-700 dark:text-gray-300">黃燈</span>
                <span class="text-xs text-gray-500 dark:text-gray-400 mt-1">中風險</span>
            </button>
              
            <button 
                @click="setPointColor('green')"
                class="flex flex-col items-center justify-center p-6 rounded-lg border-2 transition-all hover:scale-105"
                :class="selectedPoint && getPointColor(selectedPoint.longitude, selectedPoint.latitude) === 'green' 
                  ? 'border-green-500 bg-green-50 dark:bg-green-900/20' 
                  : 'border-gray-200 dark:border-gray-700 hover:border-green-300'"
              >
                <div class="w-12 h-12 rounded-full bg-green-500 mb-2 shadow-lg"></div>
                <span class="text-sm font-medium text-gray-700 dark:text-gray-300">綠燈</span>
                <span class="text-xs text-gray-500 dark:text-gray-400 mt-1">低風險</span>
            </button>
          </div>
      </div>
    </div>
      </Transition>
    </Teleport>
    
    <!-- 經常巡查模態框 -->
    <RoutineInspectionModal
      :is-visible="showRoutineInspectionModal"
      :point-info="currentInspectionPoint"
      :region-code="selectedRegionCode"
      @close="handleRoutineInspectionModalClose"
      @success="handleInspectionSuccess"
    />
    
    <!-- 特別巡查模態框 -->
    <SpecialInspectionModal
      :is-visible="showSpecialInspectionModal"
      :point-info="currentInspectionPoint"
      :region-code="selectedRegionCode"
      @close="handleSpecialInspectionModalClose"
      @success="handleInspectionSuccess"
    />
    
    <!-- 巡查記錄瀏覽頁面 -->
    <InspectionRecordsView
      :key="inspectionViewKey"
      :is-visible="showInspectionRecordsView"
      :point-info="currentInspectionPoint"
      :region-code="selectedRegionCode"
      :inspection-type="currentInspectionViewType"
      :mileage-points="currentMileagePoints"
      @close="handleInspectionRecordsViewClose"
      @navigate-to-point="handleNavigateToPoint"
      @record-updated="handleRecordUpdated"
    />
    
    <!-- 告警燈號位置確認模態框 -->
    <AlertLightConfirmModal
      :is-visible="showAlertLightConfirmModal"
      :point-info="currentAlertLightPoint"
      :is-deleting="isDeletingAlertLight"
      @confirm="handleAlertLightConfirm"
      @cancel="handleAlertLightCancel"
      @close="handleAlertLightCancel"
    />

    <Teleport to="body">
      <AlertLightSourceDialog v-if="alertSourceTarget" :light="alertSourceTarget" :region-id="selectedRegionId"
        :is-dark-mode="isDarkMode" @close="alertSourceTarget = null" @saved="applyAlertLightSource" />
    </Teleport>

    <!-- 地區資料管理面板 -->
    <component :is="warningManagementEnabled ? 'RegionManagePanel' : 'LegacyRegionManagePanel'"
      v-if="showManagePanel && selectedRegionId"
      ref="regionManager"
      :region-id="selectedRegionId"
      :region-code="selectedRegionCode"
      :region-name="currentRegionName"
      @close="showManagePanel = false"
      @layers-updated="onLayersUpdated"
      @settings-updated="managementRevision++"
    />
  </div>
</template>

<script>
import ProjectPublicationActions from '@/components/project/ProjectPublicationActions.vue'
import { apiUrl, fetchWithAccount as fetch } from '@/utils/urls.js'
import L from 'leaflet'
import { markRaw } from 'vue'
import { WarningLayerDisplay, activeWarningLayers } from '@/services/warningLayerDisplay.js'
import proj4 from 'proj4'
import ProjectMap from '@/components/project/ProjectMap.vue'
import RegionSelector from '@/components/warning/RegionSelector.vue'
import ChartDataPanel from '@/components/warning/ChartDataPanel.vue'
import CreateRegionProject from '@/components/warning/CreateRegionProject.vue'
import RegionManagePanel from '@/components/warning/RegionManagePanel.vue'
import LegacyRegionManagePanel from '@/components/warning/LegacyRegionManagePanel.vue'
import RoutineInspectionModal from '@/components/warning/RoutineInspectionModal.vue'
import SpecialInspectionModal from '@/components/warning/SpecialInspectionModal.vue'
import InspectionRecordsView from '@/components/warning/InspectionRecordsView.vue'
import AlertLightConfirmModal from '@/components/warning/AlertLightConfirmModal.vue'
import AlertLightSourceDialog from '@/components/warning/AlertLightSourceDialog.vue'
import InSARLayer from '@/components/warning/InSARLayer.vue'
import { externalLightLabel, externalLightLevel, generateWarningLightHTML } from '@/utils/warningLightMarkerHelper.js'
import { formatDateTime } from '@/utils/displayTime.js'
import { success, error, alert as showAlert } from '@/utils/simpleAlertService.js'

// 確保 proj4 在全局可用
if (typeof window !== 'undefined') {
  window.proj4 = proj4
}

// 定義台灣常用坐標系統
proj4.defs('EPSG:3826', '+proj=tmerc +lat_0=0 +lon_0=121 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs') // TWD97 TM2 zone 121
proj4.defs('EPSG:3825', '+proj=tmerc +lat_0=0 +lon_0=119 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs') // TWD97 TM2 zone 119
proj4.defs('EPSG:3827', '+proj=tmerc +lat_0=0 +lon_0=123 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs') // TWD97 TM2 zone 123
proj4.defs('EPSG:3828', '+proj=tmerc +lat_0=0 +lon_0=125 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs') // TWD97 TM2 zone 125
proj4.defs('EPSG:4326', '+proj=longlat +datum=WGS84 +no_defs') // WGS84


export default {
  name: 'EarlyWarning',
  beforeRouteLeave() {
    return this.$refs.regionManager?.confirmDiscard?.() ?? true
  },
  components: {
    ProjectPublicationActions,
    ProjectMap,
    RegionSelector,
    ChartDataPanel,
    CreateRegionProject,
    RoutineInspectionModal,
    SpecialInspectionModal,
    InspectionRecordsView,
    AlertLightConfirmModal,
    AlertLightSourceDialog,
    InSARLayer,
    RegionManagePanel,
    LegacyRegionManagePanel
  },
  inject: { isDarkMode: { default: false }, canEdit: { default: true } },
  data() {
    return {
      selectedRegionCode: null, // 用于 API 调用（region_code）
      selectedRegionId: null, // 用于标识选中的项目（region_id）
      managementRevision: 0,
      currentRegionName: '預警分析',
      regions: [],
      showCreateRegionProject: false,
      showEditRegionProject: false,
      editingRegion: null,
      // 地圖相關數據
      loadedGeojsonLayers: {},
      layerVisibility: {},
      currentBaseMap: null,
      highwayMileageVisible: false,
      // 模擬母專案對象（用於顯示地圖）
      mockParentProject: {
        projectId: 'early-warning-parent',
        project_id: 'early-warning-parent',
        name: '預警分析系統',
        is_parent: true,
        parent_project_id: null,
        location: {
          lat: 24.5,
          lng: 121.0
        }
      },
      // 監測圖資（從 API 取得，key = layer_type）
      monitoringLayers: {},
      managedLayerList: [], managedLayerError: '', managedLayerDisplay: null, managedLayerSignature: '',
      monitoringLayersRequestId: 0,
      mapRequestId: 0,
      pointColorsRequestId: 0,
      alertLightsRequestId: 0,
      disasterCountsRequestId: 0,
      heatmapRequestId: 0,
      // 當前選中路線的完整 GeoJSON（供里程樁號直接使用，不需 child 重新 fetch）
      currentRoadGeoJSON: null,
      // 當前選中的路線 GeoJSON 圖層
      currentRoadLayer: null,
      // 點位顏色配置（以座標為 key）
      pointColorMap: {},
      // 是否顯示里程數字
      showMileageLabels: false,
      // 當前地圖縮放級別
      currentZoomLevel: 16,
         // 當前選中的點位（用於設置顏色）
         selectedPoint: null,
         // 顯示顏色選擇器
         showColorPicker: false,
         // 當前選擇的路線和工務段（用於建立專案時的預覽）
         currentPreviewRoadSection: null,
         currentPreviewWorkSection: null,
         // 巡查記錄相關
         showRoutineInspectionModal: false,
         showSpecialInspectionModal: false,
         showInspectionRecordsView: false,
         currentInspectionViewType: 'routine', // 'routine' 或 'special'
         currentInspectionPoint: null, // 當前要添加巡查記錄的點位信息
         // 當前地區的所有里程點列表（用於導航）
         currentMileagePoints: [], // 格式: [{ mileage, roadSection, location, ... }]
         // 用於強制重新渲染 InspectionRecordsView
         inspectionViewKey: 0,
         // 當前打開的里程點彈窗 layer（用於功能彈窗關閉後重新顯示）
         currentMileagePopupLayer: null,
         // 管理面板
         showManagePanel: false,
         // 告警燈號位置設置相關
         showAlertLightConfirmModal: false,
         currentAlertLightPoint: null, // 當前要設置告警燈號的點位信息
         alertLightMarkers: [], // 告警燈號標記陣列 [{ marker, data }]
         alertLightMap: {}, // 告警燈號位置映射表 { "lng,lat": lightData }
         isDeletingAlertLight: false, // 是否正在刪除告警燈號
         showAlertLightStatusPanel: true, // 是否顯示告警燈號狀態面板（預設展開）
         currentAlertLights: [], // 當前地區的告警燈號列表
        alertSourceTarget: null,
        damanLightReading: null,
        disasterCountMap: {}, // 里程點災害數量映射表 { "里程數": 數量 }
        disasterHeatmapMarkers: [], // 災害熱力圖標記陣列
        showDisasterHeatmap: false, // 是否顯示 GeoTIFF 熱點圖層（可開關，控制 Hitmap.tif）
        heatmapControl: null, // 熱點圖層控制按鈕
        heatmapTiffLayer: null, // GeoTIFF 熱點圖層
        isLoadingHeatmap: false, // 是否正在載入熱點圖層
        heatmapToolAvailable: false, // 此地區是否提供熱點工具
        radarControl: null, // 空中雷達控制按鈕
        radarToolAvailable: false, // 此地區是否提供雷達工具
        showRadar: false, // 是否顯示空中雷達
        monitorStatusSummary: []
      }
    },
  watch: {},
  computed: {
    warningManagementEnabled() { return import.meta.env.VITE_WARNING_MANAGEMENT_ENABLED !== 'false' },
    damanAlertLight() {
      if (!this.warningManagementEnabled || !this.selectedRegionId ||
          !['台7線', '臺7線', 'taiwan7'].includes(this.selectedRegionCode)) return null;
      const lights = this.currentAlertLights.filter(light => {
        const lat = Number(light.latitude), lng = Number(light.longitude);
        return light.region_id === this.selectedRegionId && light.light_id &&
          light.metadata?.externalLight?.provider === 'collab-daman' && light.metadata.externalLight.sourceUrl &&
          light.latitude != null && light.longitude != null && Number.isFinite(lat) && Math.abs(lat) <= 90 &&
          Number.isFinite(lng) && Math.abs(lng) <= 180;
      });
      return lights.length === 1 ? lights[0] : null;
    },
    visibleAlertLights() {
      return this.currentAlertLights.slice(0, 6)
    },
    alertLightSummary() {
      return this.currentAlertLights.reduce((summary, light) => {
        const level = this.normalizeAlertLevel(light.current_level)
        summary[level] = (summary[level] || 0) + 1
        return summary
      }, { red: 0, yellow: 0, green: 0 })
    },
    mapLightSummary() {
      return this.currentAlertLights.reduce((summary, light) => {
        summary[this.alertLightVisual(light).currentLevel]++
        return summary
      }, { red: 0, yellow: 0, green: 0, unknown: 0 })
    },
    mapLightSummaryLabel() {
      const { red, yellow, green, unknown } = this.mapLightSummary
      return `紅燈 ${red}、黃燈 ${yellow}、綠燈 ${green}${unknown ? `、未確認 ${unknown}` : ''}`
    },
    overallRiskLevel() {
      if (this.alertLightSummary.red > 0 || this.monitorStatusSummary.some(item => item.level === 'high')) return 'high'
      if (this.alertLightSummary.yellow > 0 || this.monitorStatusSummary.some(item => item.level === 'medium')) return 'medium'
      if (!this.selectedRegionCode) return 'unknown'
      const active = this.monitorStatusSummary.filter(item => item.enabled !== false)
      if ((this.warningManagementEnabled ? active.length === 0 : active.length < 2) || active.some(item => item.level === 'unknown')) return 'unknown'
      return 'normal'
    },
    overallRiskLabel() {
      const labelMap = {
        high: '立即處置',
        medium: '注意追蹤',
        normal: '系統正常',
        unknown: this.selectedRegionCode ? '監測資料待確認' : '等待地區'
      }
      return labelMap[this.overallRiskLevel] || labelMap.unknown
    },
    highestAlertLabel() {
      const labelMap = {
        high: '紅色',
        medium: '黃色',
        normal: '綠色',
        unknown: '-'
      }
      return labelMap[this.overallRiskLevel] || '-'
    },
    lastKnownUpdate() {
      if (this.overallRiskLevel === 'unknown') return '-'
      const latest = this.monitorStatusSummary
        .map(item => String(item.text || ''))
        .find(text => /\d{1,2}:\d{2}/.test(text))
      return latest || '-'
    },
    pendingIncidentCount() {
      return this.incidentItems.filter(item => item.actionable).length
    },
    priorityCards() {
      const { red, yellow, green, unknown } = this.mapLightSummary
      const lightLevel = red ? 'high' : yellow ? 'medium' : green && !unknown ? 'normal' : 'unknown'
      return [
        {
          label: '整體風險',
          value: this.highestAlertLabel,
          hint: this.overallRiskLevel === 'normal' ? '無待處置異常' : this.overallRiskLevel === 'unknown' ? '監測資料待確認' : '請優先確認事件',
          level: this.overallRiskLevel
        },
        {
          label: '燈號分布',
          value: `${red}/${yellow}/${green}`,
          hint: unknown ? `紅 / 黃 / 綠 · ${unknown} 處未確認` : '紅 / 黃 / 綠',
          level: lightLevel
        },
        {
          label: '異常燈號',
          value: `${red + yellow} 處`,
          hint: this.currentAlertLights.length ? '紅色或黃色燈號' : '尚無已登錄燈號',
          level: lightLevel
        },
        {
          label: '待處理',
          value: `${this.pendingIncidentCount} 件`,
          hint: '事件欄可建立紀錄',
          level: this.pendingIncidentCount ? this.overallRiskLevel : 'normal'
        }
      ]
    },
    incidentItems() {
      const abnormalLights = this.currentAlertLights
        .filter(light => this.normalizeAlertLevel(light.current_level) !== 'green')
        .map((light, index) => {
          const level = this.normalizeAlertLevel(light.current_level)
          return {
            id: `light-${light.id || light.light_id || index}`,
            level,
            levelLabel: level === 'red' ? '紅色告警' : '黃色注意',
            title: light.name || light.location_name || '未命名燈號',
            detail: '燈號狀態已變更，建議查看 GIS 位置並建立處置紀錄。',
            time: this.formatIncidentTime(light.updated_at || light.updatedAt || light.created_at),
            light,
            actionable: true
          }
        })

      if (abnormalLights.length > 0) {
        return abnormalLights.sort((a, b) => (a.level === 'red' ? -1 : 1) - (b.level === 'red' ? -1 : 1))
      }

      if (!this.selectedRegionCode) {
        return [{
          id: 'empty-region',
          level: 'unknown',
          levelLabel: '尚未選取',
          title: '請先選擇監測地區',
          detail: '選擇地區後會顯示 GIS、燈號與監測趨勢。',
          time: '-',
          light: null,
          actionable: false
        }]
      }

      if (this.overallRiskLevel === 'unknown') {
        return [{ id: 'monitoring-unavailable', level: 'unknown', levelLabel: '資料待確認',
          title: '監測資料尚未齊全', detail: '部分來源無資料、連線失敗或僅有歷史紀錄，無法判定即時風險。',
          time: '-', light: null, actionable: false }]
      }

      return [{
        id: 'normal',
        level: 'normal',
        levelLabel: '正常',
        title: '目前無待確認事件',
        detail: '系統保持安靜模式，持續監測微地動、雨量與強地動資料。',
        time: this.lastKnownUpdate,
        light: null,
        actionable: false
      }]
    }
  },
  beforeUnmount() {
    this.resetRegionMap();
    this.cleanupMapResources();
  },
  methods: {
    resetRegionMap() {
      this.alertSourceTarget = null;
      this.managedLayerDisplay?.clear();
      this.managedLayerSignature = '';
      this.managedLayerList = [];
      this.managedLayerError = '';
      this.monitoringLayersRequestId += 1;
      this.mapRequestId += 1;
      this.pointColorsRequestId += 1;
      this.alertLightsRequestId += 1;
      this.disasterCountsRequestId += 1;
      this.monitoringLayers = {};
      this.pointColorMap = {};
      this.disasterCountMap = {};
      this.monitorStatusSummary = [];
      this.showDisasterHeatmap = false;
      this.removeHeatmapTiff();
      this.clearAlertLightMarkers();
      this.clearDisasterHeatmapMarkers();
      if (this.currentRoadLayer && this.$refs.projectMap?.map) {
        this.$refs.projectMap.map.removeLayer(this.currentRoadLayer);
      }
      this.currentRoadLayer = null;
      this.currentRoadGeoJSON = null;
    },
    async handleRegionChanged(regionInfo) {
      if (this.$refs.regionManager?.confirmDiscard && !this.$refs.regionManager.confirmDiscard()) return;
      this.showManagePanel = false;
      // regionInfo 可能是字符串（向后兼容）或对象 {region_id, region_code, region}
      let regionCode = null;
      let regionId = null;
      
      if (typeof regionInfo === 'string') {
        // 向后兼容：如果传入的是字符串，当作 region_code
        regionCode = regionInfo;
        // 从 regions 列表中找到对应的 region_id
        const region = this.regions.find(r => r.region_code === regionCode);
        regionId = region?.region_id || null;
      } else if (regionInfo && typeof regionInfo === 'object') {
        // 新格式：对象包含 region_id 和 region_code
        regionCode = regionInfo.region_code;
        regionId = regionInfo.region_id;
      }
      
      this.resetRegionMap();
      this.selectedRegionCode = regionCode;
      this.selectedRegionId = regionId;
      // 更新地區名稱
      const region = regionInfo?.region || this.regions.find(r => r.region_id === regionId || r.region_code === regionCode);
      if (region) {
        this.currentRegionName = region.region_name;
      }
      // 先取得監測圖資，再更新地圖（避免 race condition）
      if (regionCode) {
        await this.fetchMonitoringLayers(regionCode);
        if (this.selectedRegionId !== regionId || this.selectedRegionCode !== regionCode) return;
        await this.updateMapForRegion(regionCode);
      }
      
      // 根據地區動態添加/移除控制按鈕
      const regionName = this.currentRegionName || region?.region_name || '';
      this.updateMapControls(regionName);
    },
    handleRegionsLoaded(regions) {
      this.regions = regions;
      // 如果有選中的地區，更新名稱並載入地圖數據
      if (this.selectedRegionId) {
        const region = regions.find(r => r.region_id === this.selectedRegionId);
        if (region) {
          this.selectedRegionCode = region.region_code;
          this.currentRegionName = region.region_name;
          // 載入對應的地圖數據（先取得監測圖資）
          this.$nextTick(async () => {
            if (Object.keys(this.monitoringLayers).length === 0) {
              await this.fetchMonitoringLayers(this.selectedRegionCode);
            }
            this.updateMapForRegion(this.selectedRegionCode);
          });
        }
      }
    },
    // 處理地區刪除事件
    handleRegionDeleted() {
      // 如果當前選中的地區被刪除，清除地圖數據
      if (!this.selectedRegionCode) {
        // 清除地圖上的路線圖層
        if (this.currentRoadLayer && this.$refs.projectMap?.map) {
          this.$refs.projectMap.map.removeLayer(this.currentRoadLayer);
          this.currentRoadLayer = null;
        }
        // 清除點位顏色配置
        this.pointColorMap = {};
      }
    },
    async updateMapForRegion(regionCode, preserveZoom = false) {
      const requestId = ++this.mapRequestId;
      const regionId = this.selectedRegionId;
      const isCurrent = () => requestId === this.mapRequestId && regionId === this.selectedRegionId && regionCode === this.selectedRegionCode;
      // 根據地區代碼更新地圖位置並顯示對應的 GeoJSON 數據
      // 注意：地图数据仍使用 region_code，因为 GeoJSON 数据是按地区代码组织的
      if (!regionCode) {
        // 如果沒有選擇地區，清除地圖上的路線圖層
        if (this.currentRoadLayer && this.$refs.projectMap?.map) {
          this.$refs.projectMap.map.removeLayer(this.currentRoadLayer);
          this.currentRoadLayer = null;
        }
        // 清除告警燈號標記
        this.clearAlertLightMarkers();
        // 清除災害熱力圖標記
        this.clearDisasterHeatmapMarkers();
        return;
      }

      // 檢查地圖是否準備好，如果沒有則等待
      if (!this.$refs.projectMap || !this.$refs.projectMap.map) {
        // 等待地圖準備好（最多等待 3 秒）
        let retries = 0;
        const maxRetries = 30;
        while (retries < maxRetries && (!this.$refs.projectMap || !this.$refs.projectMap.map)) {
          if (!isCurrent()) return;
          await new Promise(resolve => setTimeout(resolve, 100));
          retries++;
        }
        if (!this.$refs.projectMap || !this.$refs.projectMap.map) {
          return;
        }
      }
      if (!isCurrent()) return;

      // 獲取地區資訊
      if (this.warningManagementEnabled) this.syncManagedLayerDisplay();
      const region = this.selectedRegionId
        ? this.regions.find(r => r.region_id === this.selectedRegionId)
        : this.regions.find(r => r.region_code === regionCode);
      if (!region) {
        return;
      }

      // 將地區代碼轉換為對應的公路編號名稱
      // 注意：有些region_code直接就是公路編號（如：'台7線'），有些是代碼（如：'taiwan7'）
      const roadSectionMap = {
        'taiwan7': '台7線',
        '台7線': '台7線', // 直接使用region_code作為公路編號的情況
        'taiwan8': '台8線',
        '台8線': '台8線',
        'taiwan8l37': '台8臨37線',
        '台8臨37線': '台8臨37線',
        'taiwan9': '台9線',
        'taiwan10': '台10線',
        'taiwan11': '台11線',
        'taiwan14': '台14線',
        'taiwan20': '台20線',
        'taiwan21': '台21線',
        'taiwan24': '台24線',
        'national1': '國道1號',
        'national3': '國道3號',
        'national5': '國道5號'
      };
      
      // 將地區代碼轉換為公路編號
      // 如果region_code已經是公路編號格式（如：'台7線'），直接使用
      // 如果是代碼格式（如：'taiwan7'），則轉換
      const roadSection = roadSectionMap[region.region_code] || region.region_code;
      
      // 從描述中提取工務段信息
      let workSection = null;
      if (region.description) {
        const workSectionMatch = region.description.match(/工務段[：:]\s*([^，,]+)/);
        if (workSectionMatch) {
          workSection = workSectionMatch[1].trim();
        }
      }
      
      
      // 載入點位顏色配置、告警燈號、災害統計（不依賴道路圖資）
      try {
        if (this.selectedRegionId) {
          await Promise.all([
            this.loadPointColors(this.selectedRegionId),
            this.loadAlertLights(this.selectedRegionId),
            this.loadDisasterCounts(this.selectedRegionId)
          ]);
        } else {
          await Promise.all([
            this.loadPointColors(regionCode),
            this.loadAlertLights(regionCode),
            this.loadDisasterCounts(regionCode)
          ]);
        }
      } catch (e) {

      }
      if (!isCurrent()) return;

      // 載入道路線形 GeoJSON 並渲染（若無圖資則略過）
      try {
        const roadLayer = this.monitoringLayers?.road
        if (!roadLayer) {

          return
        }
        const geojsonData = await this.loadWarningGeoJSON(roadLayer);
        if (!isCurrent()) return;

        // 過濾出選中路線和工務段的數據
        const filteredFeatures = geojsonData.features.filter(feature => {
          if (this.warningManagementEnabled) return this.isManagedMileageFeature(feature, roadSection, workSection);
          if (feature.properties?.公路編 !== roadSection) return false;
          if (workSection) return feature.properties?.工務段 === workSection;
          return true;
        });

        if (filteredFeatures.length === 0) {
          if (this.currentRoadLayer && this.$refs.projectMap?.map) {
            this.$refs.projectMap.map.removeLayer(this.currentRoadLayer);
            this.currentRoadLayer = null;
          }
          return;
        }

        const filteredGeoJSON = { type: 'FeatureCollection', features: filteredFeatures };

        // 儲存給里程樁號圖層直接使用（不需 ProjectMap 重新 fetch）
        this.currentRoadGeoJSON = filteredGeoJSON;

        // 保存里程點列表（用於導航）
        this.currentMileagePoints = filteredFeatures.map(feature => ({
          mileage: feature.properties?.里程數 || '',
          roadSection: feature.properties?.公路編 || '',
          location: `${feature.properties?.縣市別 || ''}${feature.properties?.鄉鎮區 || ''}${feature.properties?.村里 || ''}`,
          coordinates: feature.geometry?.coordinates || [],
          properties: feature.properties || {}
        })).sort((a, b) => this.parseMileageToNumber(a.mileage) - this.parseMileageToNumber(b.mileage));

        await this.renderRoadGeoJSON(filteredGeoJSON);
        this.renderDisasterHeatmapMarkers(filteredGeoJSON);

        if (!preserveZoom) {
          this.fitMapToRoadData(filteredGeoJSON);
        }

      } catch (error) {

      }
    },
    // 地圖準備完成事件處理
    onMapReady(map) {
      if (this.warningManagementEnabled) this.syncManagedLayerDisplay(map);
      
      // 監聽地圖縮放事件
      map.on('zoomend', () => {
        this.currentZoomLevel = map.getZoom();
        this.updateMileageTooltips();
        this.updateMileagePointSizes();
        this.updateAlertLightMarkersVisibility();
        this.updateDisasterHeatmapMarkersVisibility();
      });
      
      // 初始化縮放級別
      this.currentZoomLevel = map.getZoom();
      
      // 根據專案類型添加控制按鈕
      // 不在這裡添加，改為在選擇地區後動態添加
      // this.addHeatmapControl(map);
      // this.addRadarControl(map);
      
      // 優化拖曳性能：在拖曳時降低標記的渲染負擔（可選，如果性能需要）
      // 注意：移除這些優化以確保標記始終可見
      
      // 如果已經選擇了地區，載入對應的地圖數據
      if (this.selectedRegionCode) {
        this.$nextTick(async () => {
          // 確保監測圖資已取得才繪製路線
          if (Object.keys(this.monitoringLayers).length === 0) {
            await this.fetchMonitoringLayers(this.selectedRegionCode);
          }
          this.updateMapForRegion(this.selectedRegionCode);
          if (this.currentRegionName) {
            this.updateMapControls(this.currentRegionName);
          }
        });
      }
    },
    // 更新里程點大小（根據縮放級別）
    updateMileagePointSizes() {
      if (!this.currentRoadLayer || !this.$refs.projectMap?.map) {
            return;
          }
          
      const map = this.$refs.projectMap.map;
      const currentZoom = map.getZoom();
      const baseRadius = 4; // 基礎半徑（在縮放級別 10 時）
      const newRadius = Math.max(3, Math.min(12, baseRadius + (currentZoom - 10) * 0.8));
      
      this.currentRoadLayer.eachLayer((layer) => {
        if (layer.setRadius) {
          layer.setRadius(newRadius);
        }
      });
    },
    // 更新里程 tooltip 的顯示狀態
    updateMileageTooltips() {
      if (!this.currentRoadLayer) {
            return;
          }
          
      const shouldShow = this.showMileageLabels && 
                        this.currentZoomLevel >= 16 && 
                        this.currentZoomLevel <= 20;
      
      this.currentRoadLayer.eachLayer((layer) => {
        if (shouldShow) {
          // 如果應該顯示，檢查是否已經綁定 tooltip
          if (!layer.getTooltip()) {
            const props = layer.feature?.properties || {};
            if (props.里程數) {
              layer.bindTooltip(props.里程數, {
                permanent: true,
                direction: 'top',
                offset: [0, -10],
                className: 'mileage-tooltip',
                opacity: 1
              });
            }
          } else {
            // 如果已經有 tooltip，確保它可見
            layer.openTooltip();
          }
          } else {
          // 如果應該隱藏，移除 tooltip
          if (layer.getTooltip()) {
            layer.unbindTooltip();
          }
        }
      });
    },
    // Prefer region_id so projects sharing a road code do not share layer configuration.
    async fetchMonitoringLayers(regionCode) {
      const requestId = ++this.monitoringLayersRequestId
      this.monitoringLayers = {}
      if (!regionCode && !this.selectedRegionId) return
      try {
        if (this.warningManagementEnabled && this.selectedRegionId) {
          const res = await fetch(apiUrl(`/warning-management/regions/${encodeURIComponent(this.selectedRegionId)}/layers`))
          const json = await res.json()
          if (requestId !== this.monitoringLayersRequestId) return
          if (!res.ok || !json.success || !Array.isArray(json.data?.layers)) throw new Error(json.message || '常駐圖資清單無法讀取')
          this.managedLayerList = json.data.layers
          const primary = {}
          for (const layer of activeWarningLayers(this.managedLayerList)) if (!primary[layer.purpose]) primary[layer.purpose] = { ...layer, managed: true,
            fileUrl: apiUrl(`/warning-management/regions/${encodeURIComponent(this.selectedRegionId)}/layers/${encodeURIComponent(layer.id)}/data`) }
          this.monitoringLayers = primary
          this.managedLayerError = ''
          this.syncManagedLayerDisplay()
          return
        }
        const path = this.selectedRegionId
          ? `/warning-regions/id/${encodeURIComponent(this.selectedRegionId)}/layers`
          : `/warning-regions/${encodeURIComponent(regionCode)}/layers`
        const res = await fetch(apiUrl(path))
        const json = await res.json()
        if (requestId !== this.monitoringLayersRequestId) return
        if (res.ok !== false && json.success && Array.isArray(json.data)) {
          const map = {}
          json.data.forEach(layer => {
            map[layer.layer_type] = {
              ...layer,
              fileUrl: apiUrl(`/warning-regions/monitoring-file?path=${encodeURIComponent(layer.storage_path)}`)
            }
          })
          this.monitoringLayers = map
        }
      } catch (e) {

        if (requestId === this.monitoringLayersRequestId) {
          this.monitoringLayers = {}
          if (this.warningManagementEnabled) { this.managedLayerError = '常駐圖資無法讀取，請檢查管理服務'; this.managedLayerDisplay?.clear() }
        }
      }
    },
    syncManagedLayerDisplay(map = this.$refs.projectMap?.map) {
      if (!map || !this.selectedRegionId) return;
      if (!this.managedLayerDisplay || this.managedLayerDisplay.map !== map) {
        this.managedLayerDisplay?.clear();
        this.managedLayerDisplay = markRaw(new WarningLayerDisplay(map, { onError: message => { this.managedLayerError = message },
          onInSAR: feature => this.$refs.managedInSAR?.showTimeSeries(feature.properties || {}),
          onVisibility: (purpose, visible) => { if (purpose === 'insar') this.showRadar = visible; if (purpose === 'hotspot') this.showDisasterHeatmap = visible } }));
        this.managedLayerSignature = '';
      }
      const signature = JSON.stringify([this.selectedRegionId, this.managedLayerList]);
      if (signature === this.managedLayerSignature) return;
      this.managedLayerDisplay.update(this.selectedRegionId, this.managedLayerList, this.monitoringLayers.road?.id);
      this.managedLayerSignature = signature;
    },
    async loadWarningGeoJSON(layer) {
      if (layer.managed && this.managedLayerDisplay) return (await this.managedLayerDisplay.data(layer.id)).geojson;
      const response = await fetch(layer.fileUrl);
      if (!response.ok) throw new Error(`載入 GeoJSON 失敗: ${response.status}`);
      const body = await response.json();
      return layer.managed ? body.data?.geojson : body;
    },
    isManagedMileageFeature(feature, roadSection, workSection) {
      const properties = feature.properties || {};
      return feature.geometry?.type === 'Point' && Boolean(properties.里程數) &&
        (!properties.公路編 || properties.公路編 === roadSection) && (!workSection || !properties.工務段 || properties.工務段 === workSection);
    },
    toggleHighwayMileage() {
      this.highwayMileageVisible = !this.highwayMileageVisible
    },
    // 處理建立地區專案
    handleCreateRegionProject() {
      this.showCreateRegionProject = true;
    },
    // 處理編輯地區專案
    handleEditRegionProject(region) {
      this.editingRegion = region;
      this.showEditRegionProject = true;
    },
    // 處理建立地區專案成功
    handleRegionProjectCreated(data) {
      this.showCreateRegionProject = false;
      // 重新載入地區列表
      if (this.$refs.regionSelector) {
        this.$refs.regionSelector.loadRegions();
      }
      // 成功提示已在 CreateRegionProject 組件中顯示，這裡不需要重複顯示
    },
    // 處理更新地區專案成功
    handleRegionProjectUpdated(data) {
      this.showEditRegionProject = false;
      this.editingRegion = null;
      // 重新載入地區列表
      if (this.$refs.regionSelector) {
        this.$refs.regionSelector.loadRegions();
      }
      // 成功提示已在 CreateRegionProject 組件中顯示，這裡不需要重複顯示
    },
    // 處理路線選擇（建立專案時使用）
    async handleRoadSectionSelected(roadSection) {
      try {
        
        // 如果還沒有選擇工務段，不清除地圖也不顯示數據
        // 等待用戶選擇工務段後再顯示
        // 這裡只清除現有圖層，不載入新數據
        if (this.currentRoadLayer && this.$refs.projectMap?.map) {
          this.$refs.projectMap.map.removeLayer(this.currentRoadLayer);
          this.currentRoadLayer = null;
        }
        
      } catch (error) {

      }
    },
    // 處理工務段選擇（建立專案時使用）
    async handleWorkSectionSelected({ roadSection, workSection }) {
      try {
        
        // 保存當前預覽的路線和工務段
        this.currentPreviewRoadSection = roadSection;
        this.currentPreviewWorkSection = workSection;
        
        // 從監測圖資 API 取得道路線形
        const roadLayer = this.monitoringLayers?.road
        if (!roadLayer) {  return }
        const geojsonData = await this.loadWarningGeoJSON(roadLayer);
        
        // 過濾出選中路線和工務段的數據（只顯示該工務段的數據）
        const filteredFeatures = geojsonData.features.filter(feature => {
          if (this.warningManagementEnabled) return this.isManagedMileageFeature(feature, roadSection, workSection);
          const matchesRoad = feature.properties?.公路編 === roadSection;
          if (!matchesRoad) return false;
          
          // 必須匹配工務段
          return feature.properties?.工務段 === workSection;
        });
        
        if (filteredFeatures.length === 0) {
          // 清除現有圖層
          if (this.currentRoadLayer && this.$refs.projectMap?.map) {
            this.$refs.projectMap.map.removeLayer(this.currentRoadLayer);
            this.currentRoadLayer = null;
          }
          // 清除災害熱力圖標記
          this.clearDisasterHeatmapMarkers();
          return;
        }
        
        // 創建過濾後的 GeoJSON（只包含該工務段的數據）
        const filteredGeoJSON = {
          type: 'FeatureCollection',
          features: filteredFeatures
        };
        
        
        // 在地圖上渲染數據（只顯示該工務段的點位）
        await this.renderRoadGeoJSON(filteredGeoJSON);
        
        // 渲染災害熱力圖標記
        this.renderDisasterHeatmapMarkers(filteredGeoJSON);
        
        // 調整地圖視圖
        // 檢查是否為台7地區，如果是，則設置特定的初始視圖
        const isTaiwan7 = roadSection === '台7線';
        
        if (isTaiwan7) {
          // 台7地區：以 49.4K (049K+400) 為中心，縮放層級 17
          this.$refs.projectMap.map.setView([24.674396, 121.404444], 17);
        } else {
          // 其他地區：使用自動適應邊界
          this.fitMapToRoadData(filteredGeoJSON);
        }
        
      } catch (error) {

      }
    },
    // 載入點位顏色配置
    async loadPointColors(regionIdOrCode) {
      const requestId = ++this.pointColorsRequestId;
      this.pointColorMap = {};
      try {
        // 判断是否是 UUID 格式（包含连字符）或纯数字（旧的 integer ID）
        // UUID 格式: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
        const isUUID = typeof regionIdOrCode === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(regionIdOrCode);
        const isNumericId = typeof regionIdOrCode === 'number' || 
                           (typeof regionIdOrCode === 'string' && /^\d+$/.test(regionIdOrCode));
        const isRegionId = isUUID || isNumericId;
        
        const apiPath = isRegionId
          ? `/api/warning-regions/id/${regionIdOrCode}/point-colors`
          : `/api/warning-regions/${regionIdOrCode}/point-colors`;
        
        
        const result = await this.$api.get(apiPath.replace(/^\/api/, ''));
        if (requestId !== this.pointColorsRequestId) return;
        if (result.success) {
          // 建立顏色映射表（以座標為 key）
          this.pointColorMap = {};
          result.data.forEach(point => {
            // 確保經緯度是數字類型
            const lng = parseFloat(point.longitude);
            const lat = parseFloat(point.latitude);
            if (!isNaN(lng) && !isNaN(lat)) {
              const key = `${lng.toFixed(7)},${lat.toFixed(7)}`;
              this.pointColorMap[key] = point.point_color;
            }
          });
        }
            } catch (error) {
        if (requestId !== this.pointColorsRequestId) return;

        this.pointColorMap = {};
      }
    },
    // 獲取點位顏色
    getPointColor(longitude, latitude) {
      const key = `${parseFloat(longitude).toFixed(7)},${parseFloat(latitude).toFixed(7)}`;
      return this.pointColorMap[key] || 'green'; // 預設為綠色
    },
    // 獲取顏色對應的十六進制值
    getColorHex(color) {
      const colorMap = {
        'red': '#ef4444',
        'yellow': '#facc15',
        'green': '#22c55e'
      };
      return colorMap[color] || '#ef4444';
    },
    // 在地圖上渲染路線 GeoJSON 數據
    async renderRoadGeoJSON(geojsonData) {
      if (!this.$refs.projectMap || !this.$refs.projectMap.map) {
            return;
          }
          
      const map = this.$refs.projectMap.map;
      
      // 移除現有的路線圖層
      if (this.currentRoadLayer) {
        // 清除所有 tooltip
        this.currentRoadLayer.eachLayer((layer) => {
          if (layer.unbindTooltip) {
            layer.unbindTooltip();
          }
        });
        map.removeLayer(this.currentRoadLayer);
        this.currentRoadLayer = null;
      }
      
      // 創建新的 GeoJSON 圖層
      this.currentRoadLayer = L.geoJSON(geojsonData, {
        pointToLayer: (feature, latlng) => {
          // 獲取點位顏色
          const [lng, lat] = feature.geometry.coordinates;
          const pointColor = this.getPointColor(lng, lat);
          const colorHex = this.getColorHex(pointColor);
          
          // 根據縮放級別計算半徑（縮放級別越大，點越大）
          const currentZoom = map.getZoom();
          const baseRadius = 4; // 基礎半徑（在縮放級別 10 時）
          const radius = Math.max(3, Math.min(12, baseRadius + (currentZoom - 10) * 0.8));
          
          // 創建圓形標記
          const marker = L.circleMarker(latlng, {
            radius: radius,
            fillColor: colorHex,
            color: '#ffffff',
            weight: 2,
            opacity: 1,
            fillOpacity: 0.8
          });
          
          // 保存原始 feature 以便後續更新
          marker._originalFeature = feature;
          
          return marker;
        },
        onEachFeature: (feature, layer) => {
          // 添加彈出窗口
          const props = feature.properties || {};
          const [lng, lat] = feature.geometry.coordinates;
          
          // 創建 popup 內容的 DOM 元素
          const popupDiv = document.createElement('div');
          popupDiv.style.minWidth = '280px';
          popupDiv.style.padding = '12px';
          
          // 生成唯一的按鈕 ID
          const baseId = `${lng.toString().replace(/\./g, '_')}-${lat.toString().replace(/\./g, '_')}`;
          const riskLightBtnId = `risk-light-btn-${baseId}`;
          const disasterBtnId = `disaster-btn-${baseId}`;
          const routineBtnId = `routine-btn-${baseId}`;
          const specialBtnId = `special-btn-${baseId}`;
          
          // 生成导航按钮 ID
          const prevBtnId = `prev-btn-${baseId}`;
          const nextBtnId = `next-btn-${baseId}`;
          
          // 检查是否有相邻里程点
          const currentMileage = props.里程數 || '';
          const currentIndex = this.currentMileagePoints.findIndex(point => {
            const pointMileage = String(point.mileage || '').trim();
            return pointMileage === currentMileage;
          });
          const hasPrevious = currentIndex > 0;
          const hasNext = currentIndex >= 0 && currentIndex < this.currentMileagePoints.length - 1;
          
          // 檢查該位置是否已設置告警燈號
          const locationKey = `${parseFloat(lng).toFixed(7)},${parseFloat(lat).toFixed(7)}`;
          const hasAlertLight = !!this.alertLightMap[locationKey];
          const alertLightBtnText = hasAlertLight ? '取消告警燈號設置' : '告警燈號設置';
          const alertLightBtnColor = hasAlertLight ? '#ef4444' : '#3b82f6'; // 刪除時用紅色
          const alertLightBtnHoverColor = hasAlertLight ? '#dc2626' : '#2563eb';
          
          popupDiv.innerHTML = `
            <div style="font-weight: 600; font-size: 16px; margin-bottom: 12px; color: #1f2937; text-align: center;">
              里程數: ${props.里程數 || '-'}
            </div>
            ${hasPrevious || hasNext ? `
            <div style="display: flex; gap: 4px; margin-bottom: 12px;">
              <button 
                id="${prevBtnId}"
                style="flex: 1; padding: 8px; background-color: ${hasPrevious ? '#6b7280' : '#d1d5db'}; color: white; border: none; border-radius: 4px; cursor: ${hasPrevious ? 'pointer' : 'not-allowed'}; font-size: 13px; font-weight: 500; transition: background-color 0.2s; opacity: ${hasPrevious ? '1' : '0.5'};"
                onmouseover="${hasPrevious ? "this.style.backgroundColor='#4b5563'" : ""}"
                onmouseout="${hasPrevious ? "this.style.backgroundColor='#6b7280'" : ""}"
              >
                ← 上一點
              </button>
              <button 
                id="${nextBtnId}"
                style="flex: 1; padding: 8px; background-color: ${hasNext ? '#6b7280' : '#d1d5db'}; color: white; border: none; border-radius: 4px; cursor: ${hasNext ? 'pointer' : 'not-allowed'}; font-size: 13px; font-weight: 500; transition: background-color 0.2s; opacity: ${hasNext ? '1' : '0.5'};"
                onmouseover="${hasNext ? "this.style.backgroundColor='#4b5563'" : ""}"
                onmouseout="${hasNext ? "this.style.backgroundColor='#6b7280'" : ""}"
              >
                下一點 →
              </button>
            </div>
            ` : ''}
            <div style="display: flex; flex-direction: column; gap: 8px;">
              <div style="display: flex; gap: 6px;">
                <button 
                  id="${riskLightBtnId}"
                  style="flex: 1; padding: 8px; background-color: #3b82f6; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 500; transition: background-color 0.2s;"
                  onmouseover="this.style.backgroundColor='#2563eb'"
                  onmouseout="this.style.backgroundColor='#3b82f6'"
                >
                  設定風險燈號
                </button>
                <button 
                  id="${disasterBtnId}"
                  style="flex: 1; padding: 8px; background-color: ${alertLightBtnColor}; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 500; transition: background-color 0.2s;"
                  onmouseover="this.style.backgroundColor='${alertLightBtnHoverColor}'"
                  onmouseout="this.style.backgroundColor='${alertLightBtnColor}'"
                  data-has-alert-light="${hasAlertLight}"
                  data-light-id="${hasAlertLight ? (this.alertLightMap[locationKey]?.light_id || '') : ''}"
                >
                  ${alertLightBtnText}
                </button>
              </div>
              <div style="display: flex; gap: 6px;">
                <button 
                  id="${routineBtnId}"
                  style="flex: 1; padding: 8px; background-color: #3b82f6; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 500; transition: background-color 0.2s;"
                  onmouseover="this.style.backgroundColor='#2563eb'"
                  onmouseout="this.style.backgroundColor='#3b82f6'"
                >
                  經常巡查
                </button>
                <button 
                  id="${specialBtnId}"
                  style="flex: 1; padding: 8px; background-color: #3b82f6; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 500; transition: background-color 0.2s;"
                  onmouseover="this.style.backgroundColor='#2563eb'"
                  onmouseout="this.style.backgroundColor='#3b82f6'"
                >
                  特別巡查
                </button>
              </div>
            </div>
          `;
          
          // 綁定按鈕點擊事件
          const riskLightBtn = popupDiv.querySelector(`#${riskLightBtnId}`);
          if (riskLightBtn) {
            riskLightBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              // 保存當前彈窗 layer，以便功能彈窗關閉後重新顯示
              this.currentMileagePopupLayer = layer;
              this.handleRiskLightClick(lng, lat, props);
              layer.closePopup();
            });
          }
          
          const disasterBtn = popupDiv.querySelector(`#${disasterBtnId}`);
          if (disasterBtn) {
            disasterBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              // 保存當前彈窗 layer，以便功能彈窗關閉後重新顯示
              this.currentMileagePopupLayer = layer;
              // 檢查是否已設置告警燈號
              const hasAlertLight = disasterBtn.getAttribute('data-has-alert-light') === 'true';
              const lightId = disasterBtn.getAttribute('data-light-id') || '';
              this.handleDisasterRecordClick(lng, lat, props, hasAlertLight, lightId);
              layer.closePopup();
            });
          }
          
          const routineBtn = popupDiv.querySelector(`#${routineBtnId}`);
          if (routineBtn) {
            routineBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              // 保存當前彈窗 layer，以便功能彈窗關閉後重新顯示
              this.currentMileagePopupLayer = layer;
              this.handleRoutineInspectionClick(lng, lat, props);
              layer.closePopup();
            });
          }
          
          const specialBtn = popupDiv.querySelector(`#${specialBtnId}`);
          if (specialBtn) {
            specialBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              // 保存當前彈窗 layer，以便功能彈窗關閉後重新顯示
              this.currentMileagePopupLayer = layer;
              this.handleSpecialInspectionClick(lng, lat, props);
              layer.closePopup();
            });
          }
          
          // 綁定導航按鈕點擊事件
          const prevBtn = popupDiv.querySelector(`#${prevBtnId}`);
          if (prevBtn && hasPrevious) {
            prevBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              this.navigateToAdjacentPoint(layer, currentIndex, -1);
            });
          }
          
          const nextBtn = popupDiv.querySelector(`#${nextBtnId}`);
          if (nextBtn && hasNext) {
            nextBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              this.navigateToAdjacentPoint(layer, currentIndex, 1);
            });
          }
          
          layer.bindPopup(popupDiv);
          
          // 保存 feature 到 layer，以便後續更新 tooltip
          layer.feature = feature;
          
          // 如果開啟顯示里程數字且縮放級別在 16-20 之間，添加 tooltip
          if (this.showMileageLabels && 
              this.currentZoomLevel >= 16 && 
              this.currentZoomLevel <= 20 && 
              props.里程數) {
            layer.bindTooltip(props.里程數, {
              permanent: true,
              direction: 'top',
              offset: [0, -10],
              className: 'mileage-tooltip',
              opacity: 1
            });
          }
        }
      });
      
      // 添加到地圖
      this.currentRoadLayer.addTo(map);
      
      // 更新 tooltip 顯示狀態（根據當前縮放級別）
      this.$nextTick(() => {
        this.updateMileageTooltips();
      });
    },
    // 切換里程數字顯示
    toggleMileageLabels() {
      this.showMileageLabels = !this.showMileageLabels;
      
      // 更新 tooltip 顯示狀態（不需要重新渲染整個地圖）
      this.updateMileageTooltips();
    },
    // 組件銷毀時清理
    cleanupMapResources() {
      // 清理全局方法
      if (window.setPointColor) {
        delete window.setPointColor;
      }
      // 清理地圖圖層
      if (this.currentRoadLayer && this.$refs.projectMap?.map) {
        this.$refs.projectMap.map.removeLayer(this.currentRoadLayer);
        this.currentRoadLayer = null;
      }
      // 清理熱點圖 GeoTIFF 圖層
      this.removeHeatmapTiff();
      // 清理熱點圖層控制按鈕
      if (this.heatmapControl && this.$refs.projectMap?.map) {
        try {
          this.$refs.projectMap.map.removeControl(this.heatmapControl);
        } catch (error) {
        }
        this.heatmapControl = null;
      }
      
      if (this.radarControl && this.$refs.projectMap?.map) {
        try {
          this.$refs.projectMap.map.removeControl(this.radarControl);
        } catch (error) {
        }
        this.radarControl = null;
      }
    },
    // 處理點位點擊
    handlePointClick(feature, layer) {
      const [lng, lat] = feature.geometry.coordinates;
      const props = feature.properties || {};
      this.handlePointColorClick(lng, lat, props.公路編 || '', props.里程數 || '');
    },
    // 處理點位顏色設置點擊
    handlePointColorClick(longitude, latitude, roadSection, mileage) {
      this.selectedPoint = {
        longitude,
        latitude,
        roadSection,
        mileage
      };
      this.showColorPicker = true;
    },
    // 處理設置告警燈號點擊
    handleRiskLightClick(longitude, latitude, props) {
      // 使用現有的顏色選擇器功能來設置告警燈號
      this.handlePointColorClick(longitude, latitude, props.公路編 || '', props.里程數 || '');
    },
    // 處理增加災害紀錄點擊
    handleDisasterRecordClick(longitude, latitude, props, hasAlertLight = false, lightId = '') {
      // 保存當前彈窗 layer，以便功能彈窗關閉後重新顯示
      this.currentMileagePopupLayer = null; // 將在彈窗中設置
      
      // 構建點位信息
      this.currentAlertLightPoint = {
        longitude,
        latitude,
        mileage: props.里程數 || '',
        roadSection: props.公路編 || '',
        location: `${props.縣市別 || ''} ${props.鄉鎮區 || ''} ${props.村里 || ''}`.trim() || '-',
        lightId: lightId // 如果是刪除，需要 lightId
      };
      
      // 設置是否正在刪除
      this.isDeletingAlertLight = hasAlertLight;
      
      // 顯示確認模態框
      this.showAlertLightConfirmModal = true;
    },
    // 處理告警燈號位置確認
    async handleAlertLightConfirm() {
      if (!this.currentAlertLightPoint || !this.selectedRegionCode) {
        error(this.isDeletingAlertLight ? '缺少必要信息，無法取消告警燈號設置' : '缺少必要信息，無法設置告警燈號');
        this.showAlertLightConfirmModal = false;
        return;
      }
      
      try {
        if (this.isDeletingAlertLight) {
          // 刪除告警燈號位置
          if (!this.currentAlertLightPoint.lightId) {
            error('缺少告警燈號ID，無法刪除');
            this.showAlertLightConfirmModal = false;
            return;
          }
          
          // 优先使用 region_id
          const apiPath = this.selectedRegionId
            ? `/api/warning-regions/id/${this.selectedRegionId}/alert-lights/${this.currentAlertLightPoint.lightId}`
            : `/api/warning-regions/${this.selectedRegionCode}/alert-lights/${this.currentAlertLightPoint.lightId}`;
          const result = await this.$api.delete(apiPath.replace(/^\/api/, ''));
          
          if (result.success) {
            success('告警燈號位置已成功取消');
            
            // 從地圖上移除標記
            const locationKey = `${parseFloat(this.currentAlertLightPoint.longitude).toFixed(7)},${parseFloat(this.currentAlertLightPoint.latitude).toFixed(7)}`;
            this.removeAlertLightMarker(locationKey);
            
            // 從映射表中移除
            delete this.alertLightMap[locationKey];
            
            // 從當前告警燈號列表中移除
            this.currentAlertLights = this.currentAlertLights.filter(
              light => light.light_id !== this.currentAlertLightPoint.lightId
            );
            
            // 關閉確認模態框
            this.showAlertLightConfirmModal = false;
            this.currentAlertLightPoint = null;
            this.isDeletingAlertLight = false;
            
            // 保存當前地圖縮放層級和中心點
            const map = this.$refs.projectMap?.map;
            let currentZoom = null;
            let currentCenter = null;
            if (map) {
              currentZoom = map.getZoom();
              currentCenter = map.getCenter();
            }
            
            // 重新渲染地圖圖層以更新按鈕文字（保持縮放層級）
            if (this.selectedRegionCode) {
              await this.updateMapForRegion(this.selectedRegionCode, true);
            }
            
            // 恢復地圖縮放層級和中心點
            if (map && currentZoom !== null && currentCenter !== null) {
              map.setView(currentCenter, currentZoom, {
                animate: false
              });
            }
          } else {
            error(result.message || '取消告警燈號設置失敗');
          }
        } else {
          // 創建告警燈號位置（仍使用 region_code，因为创建时需要 region_code）
          const createResult = await this.$api.post(
            `/warning-regions/${this.selectedRegionCode}/alert-lights`,
            {
              longitude: this.currentAlertLightPoint.longitude,
              latitude: this.currentAlertLightPoint.latitude,
              roadSection: this.currentAlertLightPoint.roadSection,
              mileage: this.currentAlertLightPoint.mileage
            }
          );
          
          if (createResult.success) {
            success('告警燈號位置已成功設置');
            
            // 在地圖上顯示紅綠燈標記
            await this.createAlertLightMarker(createResult.data);
            
            // 更新映射表
            const locationKey = `${parseFloat(this.currentAlertLightPoint.longitude).toFixed(7)},${parseFloat(this.currentAlertLightPoint.latitude).toFixed(7)}`;
            this.alertLightMap[locationKey] = createResult.data;
            
            // 更新當前告警燈號列表
            this.currentAlertLights.push(createResult.data);
            
            // 關閉確認模態框
            this.showAlertLightConfirmModal = false;
            this.currentAlertLightPoint = null;
            this.isDeletingAlertLight = false;
            
            // 保存當前地圖縮放層級和中心點
            const map = this.$refs.projectMap?.map;
            let currentZoom = null;
            let currentCenter = null;
            if (map) {
              currentZoom = map.getZoom();
              currentCenter = map.getCenter();
            }
            
            // 重新渲染地圖圖層以更新按鈕文字（保持縮放層級）
            if (this.selectedRegionCode) {
              await this.updateMapForRegion(this.selectedRegionCode, true);
            }
            
            // 恢復地圖縮放層級和中心點
            if (map && currentZoom !== null && currentCenter !== null) {
              map.setView(currentCenter, currentZoom, {
                animate: false
              });
            }
          } else {
            error(createResult.message || '設置告警燈號失敗');
          }
        }
      } catch (err) {

        const errorMessage = err.response?.data?.message || err.message || (this.isDeletingAlertLight ? '取消告警燈號設置失敗' : '設置告警燈號失敗');
        error(errorMessage);
      }
    },
    // 管理面板：圖資更新後重新抓取 monitoring layers
    async onLayersUpdated() {
      if (this.selectedRegionCode) {
        const regionId = this.selectedRegionId
        const regionCode = this.selectedRegionCode
        const restoreHeatmap = this.showDisasterHeatmap
        await this.fetchMonitoringLayers(this.selectedRegionCode)
        if (regionId !== this.selectedRegionId || regionCode !== this.selectedRegionCode) return
        if (this.warningManagementEnabled) { await this.updateMapForRegion(regionCode, true); this.updateMapControls(this.currentRegionName); return }
        this.removeHeatmapTiff()
        this.showDisasterHeatmap = restoreHeatmap && Boolean(this.monitoringLayers.hotspot)
        if (this.showDisasterHeatmap) await this.loadHeatmapTiff()
        if (this.currentRoadLayer && this.$refs.projectMap?.map) {
          this.$refs.projectMap.map.removeLayer(this.currentRoadLayer)
          this.currentRoadLayer = null
          this.currentRoadGeoJSON = null
        }
        await this.updateMapForRegion(regionCode, true)
      }
    },
    // 處理告警燈號位置取消
    handleAlertLightCancel() {
      this.showAlertLightConfirmModal = false;
      this.currentAlertLightPoint = null;
      this.isDeletingAlertLight = false;
      // 重新打開里程點彈窗
      this.reopenMileagePopup();
    },
    // 載入告警燈號位置
    async loadAlertLights(regionIdOrCode) {
      const requestId = ++this.alertLightsRequestId;
      if (!regionIdOrCode) {
        return;
      }
      
      try {
        // 清除現有標記
        this.clearAlertLightMarkers();
        
        // 判断是否是 UUID 格式（包含连字符）或纯数字（旧的 integer ID）
        const isUUID = typeof regionIdOrCode === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(regionIdOrCode);
        const isNumericId = typeof regionIdOrCode === 'number' || 
                           (typeof regionIdOrCode === 'string' && /^\d+$/.test(regionIdOrCode));
        const isRegionId = isUUID || isNumericId;
        
        const apiPath = isRegionId
          ? `/api/warning-regions/id/${regionIdOrCode}/alert-lights`
          : `/api/warning-regions/${regionIdOrCode}/alert-lights`;
        
        
        const result = await this.$api.get(apiPath.replace(/^\/api/, ''));
        if (requestId !== this.alertLightsRequestId) return;
        
        if (result.success && result.data) {
          const lights = result.data;
          
          // 更新當前告警燈號列表
          this.currentAlertLights = lights;
          
          // 清空映射表
          this.alertLightMap = {};
          
          // 為每個告警燈號創建標記並更新映射表
          for (const lightData of lights) {
            if (requestId !== this.alertLightsRequestId) return;
            await this.createAlertLightMarker(lightData);
            if (requestId !== this.alertLightsRequestId) return;
            // 更新映射表
            const locationKey = `${parseFloat(lightData.longitude).toFixed(7)},${parseFloat(lightData.latitude).toFixed(7)}`;
            this.alertLightMap[locationKey] = lightData;
          }
        } else {
          this.currentAlertLights = [];
        }
      } catch (error) {
        if (requestId !== this.alertLightsRequestId) return;

        this.clearAlertLightMarkers();
      }
    },
    // 創建告警燈號標記
    async createAlertLightMarker(lightData) {
      if (!this.$refs.projectMap || !this.$refs.projectMap.map) {
        return;
      }
      
      const map = this.$refs.projectMap.map;
      const lat = parseFloat(lightData.latitude);
      const lng = parseFloat(lightData.longitude);
      
      if (!lat || !lng || isNaN(lat) || isNaN(lng)) {
        return;
      }
      
      const currentZoom = map.getZoom();
      
      // 告警燈號標記位置在里程點上方（稍微偏移）
      const offsetLat = lat + 0.0001; // 向上偏移約 11 米
      const marker = L.marker([offsetLat, lng], {
        icon: this.alertLightIcon(lightData, currentZoom),
        zIndexOffset: 2000 // 確保告警燈號標記在里程點之上
      });
      
      // 添加點擊事件和說明彈窗
      marker.on('click', () => {
        const popupContent = this.generateAlertLightDescription(lightData);
        marker.bindPopup(popupContent).openPopup();
      });
      
      // 初始狀態：根據當前縮放層級決定是否顯示
      if (currentZoom >= 16 && currentZoom <= 20) {
        marker.addTo(map);
      }
      
      // 存儲標記和數據
      this.alertLightMarkers.push({
        marker: marker,
        data: lightData
      });
    },
    alertLightVisual(light) {
      const external = this.warningManagementEnabled && light.metadata?.externalLight?.provider === 'collab-daman';
      if (!external) return { external, currentLevel: this.normalizeAlertLevel(light.current_level) };
      const reading = this.damanLightReading;
      const matches = reading && reading.lightId === light.light_id && reading.regionId === light.region_id &&
        this.damanAlertLight?.light_id === light.light_id;
      return { external, currentLevel: matches ? reading.level : 'unknown' };
    },
    alertLightIcon(light, zoom) {
      const visual = this.alertLightVisual(light);
      const html = generateWarningLightHTML({ ...visual, routeName: light.road_section,
        isRedLightOn: light.is_red_light_on, showSpecialAlert: light.show_special_alert,
        specialAlertCountdown: light.special_alert_countdown || 0 }, zoom);
      const scale = Math.pow(1.2, zoom - 16) * 0.8;
      const width = Math.round(90 * scale), height = Math.round(50 * scale);
      return L.divIcon({ className: 'warning-light-marker-icon', html,
        iconSize: [width, height], iconAnchor: [width / 2, height], popupAnchor: [0, -10] });
    },
    handleDamanLightReading({ regionId, lightId, color }) {
      if (regionId !== this.selectedRegionId || lightId !== this.damanAlertLight?.light_id) return;
      const level = externalLightLevel(color), previous = this.damanLightReading;
      if (previous?.lightId === lightId && previous.regionId === regionId && previous.level === level) return;
      this.damanLightReading = { regionId, lightId, level };
      this.refreshAlertLightAppearance(lightId);
    },
    refreshAlertLightAppearance(lightId) {
      const map = this.$refs.projectMap?.map;
      const entry = this.alertLightMarkers.find(({ data }) => data.light_id === lightId);
      if (!map || !entry) return;
      entry.marker.setIcon(this.alertLightIcon(entry.data, map.getZoom()));
      if (entry.marker.isPopupOpen()) entry.marker.setPopupContent(this.generateAlertLightDescription(entry.data));
    },
    applyAlertLightSource({ lightId, sourceUrl }) {
      if (this.alertSourceTarget?.light_id !== lightId) return;
      const light = this.currentAlertLights.find(row => row.light_id === lightId && row.region_id === this.selectedRegionId);
      this.alertSourceTarget = null;
      if (!light) return;
      const metadata = { ...light.metadata };
      if (sourceUrl) metadata.externalLight = { provider: 'collab-daman', sourceUrl };
      else {
        delete metadata.externalLight;
        if (this.damanLightReading?.lightId === lightId) this.damanLightReading = null;
      }
      light.metadata = metadata;
      this.refreshAlertLightAppearance(lightId);
      this.$refs.projectMap?.map?.closePopup();
    },
    locateDamanLight() {
      const light = this.damanAlertLight;
      const map = this.$refs.projectMap?.map;
      const entry = light && this.alertLightMarkers.find(({ data }) => data.light_id === light.light_id);
      if (!map || !entry) return;
      this.$refs.monitorMapSection?.scrollIntoView({ block: 'nearest' });
      map.invalidateSize();
      map.setView([Number(light.latitude), Number(light.longitude)], 17, { animate: false });
      entry.marker.fire('click');
    },
    // 清除告警燈號標記
    clearAlertLightMarkers() {
      this.alertLightMarkers.forEach(({ marker }) => {
        if (this.$refs.projectMap?.map && this.$refs.projectMap.map.hasLayer(marker)) {
          this.$refs.projectMap.map.removeLayer(marker);
        }
      });
      this.alertLightMarkers = [];
      this.alertLightMap = {};
      this.currentAlertLights = [];
      this.damanLightReading = null;
    },
    // 載入災害數量統計
    async loadDisasterCounts(regionIdOrCode) {
      const requestId = ++this.disasterCountsRequestId;
      this.disasterCountMap = {};
      if (!regionIdOrCode) {
        return;
      }
      
      try {
        // 判断是否是 UUID 格式（包含连字符）或纯数字（旧的 integer ID）
        const isUUID = typeof regionIdOrCode === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(regionIdOrCode);
        const isNumericId = typeof regionIdOrCode === 'number' || 
                           (typeof regionIdOrCode === 'string' && /^\d+$/.test(String(regionIdOrCode)));
        const isRegionId = isUUID || isNumericId;
        
        const apiPath = isRegionId
          ? `/api/warning-regions/id/${regionIdOrCode}/disaster-counts`
          : `/api/warning-regions/${regionIdOrCode}/disaster-counts`;
        
        
        const result = await this.$api.get(apiPath.replace(/^\/api/, ''));
        if (requestId !== this.disasterCountsRequestId) return;
        
        if (result.success && result.data) {
          this.disasterCountMap = result.data;
        } else {
          this.disasterCountMap = {};
        }
      } catch (error) {
        if (requestId !== this.disasterCountsRequestId) return;


        this.disasterCountMap = {};
      }
    },
    // 清除災害熱力圖標記
    clearDisasterHeatmapMarkers() {
      this.disasterHeatmapMarkers.forEach(({ marker }) => {
        if (this.$refs.projectMap?.map && this.$refs.projectMap.map.hasLayer(marker)) {
          this.$refs.projectMap.map.removeLayer(marker);
        }
      });
      this.disasterHeatmapMarkers = [];
    },
    // 計算兩點之間的距離（米）
    calculateDistance(lat1, lng1, lat2, lng2) {
      const R = 6371000; // 地球半徑（米）
      const dLat = (lat2 - lat1) * Math.PI / 180;
      const dLng = (lng2 - lng1) * Math.PI / 180;
      const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
                Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
                Math.sin(dLng / 2) * Math.sin(dLng / 2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      return R * c;
    },
    // 聚合相鄰的點
    clusterDisasterPoints(points, zoomLevel) {
      if (zoomLevel >= 16) {
        // 縮放級別高時，不聚合，顯示所有點
        return points.map(p => ({ ...p, clusterId: p.mileage }));
      }
      
      // 根據縮放級別確定聚合距離閾值（米）
      // 縮放級別越低，聚合距離越大
      const clusterDistance = zoomLevel >= 15 ? 100 : // 15級：100米
                              zoomLevel >= 14 ? 200 : // 14級：200米
                              zoomLevel >= 13 ? 400 : // 13級：400米
                              800; // 12級及以下：800米
      
      const clusters = [];
      const processed = new Set();
      
      points.forEach((point, index) => {
        if (processed.has(index)) return;
        
        const cluster = {
          lat: point.lat,
          lng: point.lng,
          count: point.count,
          mileages: [point.mileage],
          indices: [index]
        };
        
        // 查找相鄰的點
        points.forEach((otherPoint, otherIndex) => {
          if (otherIndex === index || processed.has(otherIndex)) return;
          
          const distance = this.calculateDistance(
            point.lat, point.lng,
            otherPoint.lat, otherPoint.lng
          );
          
          if (distance <= clusterDistance) {
            // 合併到當前聚合
            cluster.count += otherPoint.count;
            cluster.mileages.push(otherPoint.mileage);
            cluster.indices.push(otherIndex);
            processed.add(otherIndex);
            
            // 更新聚合中心（使用加權平均）
            const totalCount = cluster.count;
            cluster.lat = (cluster.lat * (totalCount - otherPoint.count) + otherPoint.lat * otherPoint.count) / totalCount;
            cluster.lng = (cluster.lng * (totalCount - otherPoint.count) + otherPoint.lng * otherPoint.count) / totalCount;
          }
        });
        
        processed.add(index);
        clusters.push(cluster);
      });
      
      return clusters.map((cluster, idx) => ({
        ...cluster,
        clusterId: `cluster_${idx}`,
        mileage: cluster.mileages[0] // 使用第一個里程作為主里程
      }));
    },
    // 更新災害熱力圖標記可見性和聚合（根據縮放級別）
    updateDisasterHeatmapMarkersVisibility() {
      if (!this.$refs.projectMap?.map || !this.currentRoadLayer) {
        return;
      }
      
      const currentZoom = this.$refs.projectMap.map.getZoom();
      // 災害計數標記始終顯示（當縮放級別 >= 12 且有數據時）
      const shouldShow = currentZoom >= 12 && Object.keys(this.disasterCountMap).length > 0;
      
      
      if (!shouldShow) {
        // 隱藏所有標記（縮放級別太小或無數據）
        this.clearDisasterHeatmapMarkers();
        return;
      }
      
      // 從 GeoJSON 圖層重新獲取所有原始點數據
      const originalPoints = [];
      this.currentRoadLayer.eachLayer((layer) => {
        if (layer.feature) {
          const props = layer.feature.properties || {};
          const mileage = props.里程數 || '';
          const count = this.disasterCountMap[mileage] || 0;
          if (count > 0) {
            const [lng, lat] = layer.feature.geometry.coordinates;
            originalPoints.push({ mileage, count, lat, lng });
          }
        }
      });
      
      // 根據當前縮放級別重新聚合
      const clusteredPoints = this.clusterDisasterPoints(originalPoints, currentZoom);
      
      // 清除現有標記
      this.clearDisasterHeatmapMarkers();
      
      // 重新創建標記（使用聚合後的數據）
      // 這樣可以確保隨著放大，聚合的標記會分散開來
      clusteredPoints.forEach(cluster => {
        const isCluster = cluster.mileages && cluster.mileages.length > 1;
        this.createDisasterHeatmapMarker(
          cluster.mileage,
          cluster.lat,
          cluster.lng,
          cluster.count,
          isCluster,
          cluster.mileages || [cluster.mileage]
        );
      });
    },
    // 創建災害熱力圖標記（使用熱力渲染圖樣式）
    createDisasterHeatmapMarker(mileage, lat, lng, count, isCluster = false, clusterMileages = []) {
      if (!this.$refs.projectMap?.map || count === 0) {
        return;
      }
      
      const map = this.$refs.projectMap.map;
      
      // 根據數量確定顏色
      let color;
      if (count === 0) {
        color = '#22c55e'; // 綠色
      } else if (count >= 1 && count <= 5) {
        color = '#facc15'; // 黃色
        } else {
        color = '#ef4444'; // 紅色
      }
      
      // 根據數量計算圓形大小（基礎大小 + 數量 * 增量）
      const baseSize = 20; // 基礎大小（像素）
      const sizeIncrement = 3; // 每個災害增加的大小
      const maxSize = 60; // 最大大小（像素）
      const size = Math.min(maxSize, baseSize + (count * sizeIncrement));
      const radius = size / 2; // 半徑
      
      // 創建自定義圖標（帶數字的半透明圓形）
      const iconHTML = `
        <div style="
          width: ${size}px;
          height: ${size}px;
          border-radius: 50%;
          background-color: ${color};
          border: 2px solid ${color};
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
          display: flex;
          align-items: center;
          justify-content: center;
          color: white;
          font-weight: bold;
          font-size: ${Math.max(10, Math.min(16, size * 0.35))}px;
          text-shadow: 0 1px 2px rgba(0, 0, 0, 0.5);
          opacity: 0.8;
        " class="disaster-heatmap-circle">
          ${count}
        </div>
      `;
      
      const customIcon = L.divIcon({
        className: 'disaster-heatmap-icon',
        html: iconHTML,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
        popupAnchor: [0, -size / 2]
      });
      
      // 使用 marker 創建熱力渲染圖（帶數字的半透明圓形）
      // 設置 interactive: false 讓標記不接收鼠標事件，從而允許地圖正常拖動
      const marker = L.marker([lat, lng], {
        icon: customIcon,
        zIndexOffset: 1500,
        // 設置為 false 讓點擊事件穿透到地圖，不阻止地圖拖動
        interactive: false
      });
      
      // 注意：由於 interactive: false，標記不會接收點擊事件
      // 如果需要查看災害信息，可以通過其他方式（如側邊欄或工具提示）顯示
      
      // 根據當前縮放級別決定是否顯示
      // 災害計數標記常駐顯示，不受 GeoTIFF 熱點圖層開關影響
      const currentZoom = map.getZoom();
      if (currentZoom >= 12) {
        marker.addTo(map);
      }
      
      // 優化性能：確保標記不接收鼠標事件，但不影響位置
      this.$nextTick(() => {
        if (marker._icon) {
          marker._icon.style.pointerEvents = 'none'; // 確保不接收鼠標事件
        }
      });
      
      // 存儲標記
      this.disasterHeatmapMarkers.push({
        marker: marker,
        mileage: mileage,
        count: count,
        lat: lat,
        lng: lng,
        isCluster: isCluster,
        clusterMileages: clusterMileages
      });
    },
    // 渲染災害熱力圖標記
    renderDisasterHeatmapMarkers(geojsonData) {
      // 先清除現有標記
      this.clearDisasterHeatmapMarkers();
      
      if (!geojsonData || !geojsonData.features) {
        return;
      }
      
      
      // 檢查縮放級別
      const currentZoom = this.$refs.projectMap?.map?.getZoom() || 16;
      if (currentZoom < 12) {
        return;
      }
      
      // 收集所有有災害記錄的點
      const points = [];
      geojsonData.features.forEach(feature => {
        const props = feature.properties || {};
        const mileage = props.里程數 || '';
        const [lng, lat] = feature.geometry.coordinates;
        
        // 查找該里程點的災害數量
        const count = this.disasterCountMap[mileage] || 0;
        
        // 如果有災害記錄，添加到點列表
        if (count > 0) {
          points.push({ mileage, count, lat, lng });
        }
      });
      
      
      // 如果沒有災害點，直接返回
      if (points.length === 0) {
        return;
      }
      
      // 根據當前縮放級別決定是否聚合
      const clusteredPoints = this.clusterDisasterPoints(points, currentZoom);
      
      // 創建標記
      clusteredPoints.forEach(cluster => {
        const isCluster = cluster.mileages && cluster.mileages.length > 1;
        this.createDisasterHeatmapMarker(
          cluster.mileage,
          cluster.lat,
          cluster.lng,
          cluster.count,
          isCluster,
          cluster.mileages || [cluster.mileage]
        );
      });
      
    },
    // 添加熱點圖層控制按鈕（地圖左上角）
    addHeatmapControl(map) {
      const L = window.L
      if (!L || !map) return
      
      const self = this
      const HeatmapControl = L.Control.extend({
        onAdd: function() {
          const container = L.DomUtil.create('div', 'heatmap-control leaflet-bar leaflet-control')
          
          // 固定樣式（不隨面板移動）
          container.style.cssText = `
            background: white;
            border: 2px solid rgba(0,0,0,0.2);
            border-radius: 8px;
            box-shadow: 0 2px 8px rgba(0,0,0,0.15);
            cursor: pointer;
            width: 40px;
            height: 40px;
            display: flex;
            align-items: center;
            justify-content: center;
            transition: background-color 0.2s, border-color 0.2s, box-shadow 0.15s, transform 0.15s;
          `

          // 創建按鈕內容
          const updateButton = () => {
            const isActive = self.showDisasterHeatmap
            container.style.backgroundColor = isActive ? '#ef4444' : 'white'
            container.style.borderColor = isActive ? '#dc2626' : 'rgba(0,0,0,0.2)'
            container.title = isActive ? '隱藏 GeoTIFF 熱點圖層' : '顯示 GeoTIFF 熱點圖層'
            
            container.innerHTML = `
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${isActive ? 'white' : '#ef4444'}" stroke-width="2">
                <circle cx="12" cy="12" r="10" opacity="0.3"/>
                <circle cx="12" cy="12" r="6" opacity="0.6"/>
                <circle cx="12" cy="12" r="2" fill="${isActive ? 'white' : '#ef4444'}"/>
              </svg>
            `
          }

          // 初始化
          updateButton()
          
          // 點擊事件
          L.DomEvent.on(container, 'click', (e) => {
            L.DomEvent.stopPropagation(e)
            L.DomEvent.preventDefault(e)
            self.toggleDisasterHeatmap()
            updateButton()
          })
          
          // Hover 效果
          container.addEventListener('mouseenter', () => {
            container.style.transform = 'scale(1.05)'
            container.style.boxShadow = '0 4px 12px rgba(0,0,0,0.25)'
          })
          
          container.addEventListener('mouseleave', () => {
            container.style.transform = 'scale(1)'
            container.style.boxShadow = '0 2px 8px rgba(0,0,0,0.15)'
          })
          
          // 防止地圖事件冒泡
          L.DomEvent.disableClickPropagation(container)
          
          // 保存更新函數，以便外部調用
          this.updateButton = updateButton
          
          return container
        }
      })
      
      this.heatmapControl = new HeatmapControl({
        position: 'topright'
      }).addTo(map)
    },
    
    // 添加空中雷達控制按鈕（在熱點圖層按鈕下方）
    addRadarControl(map) {
      const L = window.L
      if (!L || !map) return
      
      const self = this
      const RadarControl = L.Control.extend({
        onAdd: function() {
          const container = L.DomUtil.create('div', 'radar-control leaflet-bar leaflet-control')
          
          // 固定樣式（不隨面板移動）
          container.style.cssText = `
            background: white;
            border: 2px solid rgba(0,0,0,0.2);
            border-radius: 8px;
            box-shadow: 0 2px 8px rgba(0,0,0,0.15);
            cursor: pointer;
            width: 40px;
            height: 40px;
            display: flex;
            align-items: center;
            justify-content: center;
            transition: background-color 0.2s, border-color 0.2s, box-shadow 0.15s, transform 0.15s;
          `

          // 創建按鈕內容
          const updateButton = () => {
            const isActive = self.showRadar
            container.style.backgroundColor = isActive ? '#3b82f6' : 'white'
            container.style.borderColor = isActive ? '#2563eb' : 'rgba(0,0,0,0.2)'
            container.title = isActive ? '關閉空中雷達' : '開啟空中雷達'
            
            // 雷達圖標（類似掃描雷達的圖標）
            container.innerHTML = `
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${isActive ? 'white' : '#3b82f6'}" stroke-width="2">
                <circle cx="12" cy="12" r="10" opacity="0.3"/>
                <circle cx="12" cy="12" r="6" opacity="0.5"/>
                <circle cx="12" cy="12" r="2" opacity="0.8"/>
                <line x1="12" y1="12" x2="12" y2="4" opacity="0.9"/>
                <path d="M 12 12 L 18 8" opacity="0.7" stroke-linecap="round"/>
              </svg>
            `
          }
          
          // 初始化
          updateButton()
          
          // 點擊事件
          L.DomEvent.on(container, 'click', (e) => {
            L.DomEvent.stopPropagation(e)
            L.DomEvent.preventDefault(e)
            self.toggleRadar()
            updateButton()
          })
          
          // Hover 效果
          container.addEventListener('mouseenter', () => {
            container.style.transform = 'scale(1.05)'
            container.style.boxShadow = '0 4px 12px rgba(0,0,0,0.25)'
          })
          
          container.addEventListener('mouseleave', () => {
            container.style.transform = 'scale(1)'
            container.style.boxShadow = '0 2px 8px rgba(0,0,0,0.15)'
          })
          
          // 防止地圖事件冒泡
          L.DomEvent.disableClickPropagation(container)
          
          // 保存更新函數，以便外部調用
          this.updateButton = updateButton
          
          return container
        }
      })
      
      this.radarControl = new RadarControl({
        position: 'topright'
      }).addTo(map)
    },
    
    // 切換空中雷達顯示（InSAR地表形變數據）
    toggleRadar() {
      if (!this.radarToolAvailable) return
      this.showRadar = !this.showRadar
      if (this.warningManagementEnabled) { this.managedLayerDisplay?.setPurposeVisible('insar', this.showRadar); return }
      
      if (this.radarControl && this.radarControl.updateButton) {
        this.radarControl.updateButton()
      }
      
      // InSAR 圖層的顯示/隱藏由 InSARLayer 組件通過 :is-active prop 自動處理
      if (this.showRadar) {
      } else {
      }
    },
    
    // 根據地區更新地圖控制按鈕
    updateMapControls(regionName) {
      
      if (!this.$refs.projectMap?.map) {
        return
      }
      
      const map = this.$refs.projectMap.map
      const name = regionName || ''
      
      // 判斷應該顯示哪些按鈕
      const shouldShowHeatmap = this.warningManagementEnabled ? Boolean(this.monitoringLayers.hotspot) : name.includes('臺8線') || name.includes('台8線') ||
                                name.includes('臨37') || name.includes('临37')
      const shouldShowRadar = this.warningManagementEnabled ? Boolean(this.monitoringLayers.insar) : name.includes('臺7線') || name.includes('台7線') ||
                              name.includes('台7') || name.includes('臺7')
      
      // 移除現有的按鈕
      if (this.heatmapControl) {
        try {
          map.removeControl(this.heatmapControl)
          this.heatmapControl = null
        } catch (e) {
        }
      }
      
      if (this.radarControl) {
        try {
          map.removeControl(this.radarControl)
          this.radarControl = null
        } catch (e) {
        }
      }

      this.heatmapToolAvailable = shouldShowHeatmap
      this.radarToolAvailable = shouldShowRadar

      if (!shouldShowHeatmap && this.showDisasterHeatmap) {
        this.showDisasterHeatmap = false
        this.removeHeatmapTiff()
      }

      if (!shouldShowRadar) {
        this.showRadar = false
      }

      this.refreshMapSize()
    },
    
    // 切換 GeoTIFF 熱點圖層顯示（Hitmap.tif）
    // 注意：災害計數標記常駐顯示，不受此開關影響
    async toggleDisasterHeatmap() {
      if (!this.heatmapToolAvailable) return
      if (!this.$refs.projectMap?.map) return
      this.showDisasterHeatmap = !this.showDisasterHeatmap
      if (this.warningManagementEnabled) { this.managedLayerDisplay?.setPurposeVisible('hotspot', this.showDisasterHeatmap); return }
      
      if (this.showDisasterHeatmap) {
        // 顯示：加載 GeoTIFF 圖層（Hitmap.tif）
        await this.loadHeatmapTiff()
      } else {
        // 隱藏：移除 GeoTIFF 圖層
        this.removeHeatmapTiff()
      }
      
    },
    
    // 加載熱點圖 GeoTIFF
    async loadHeatmapTiff() {
      if (this.warningManagementEnabled) { this.managedLayerDisplay?.setPurposeVisible('hotspot', this.showDisasterHeatmap); return }
      if (this.isLoadingHeatmap || this.heatmapTiffLayer) {
        return
      }
      const requestId = ++this.heatmapRequestId
      const map = this.$refs.projectMap?.map
      const hotspotLayer = this.monitoringLayers?.hotspot
      const isCurrent = () => requestId === this.heatmapRequestId && this.showDisasterHeatmap && map === this.$refs.projectMap?.map
      try {
        this.isLoadingHeatmap = true
        if (!hotspotLayer || !map) {
          this.showDisasterHeatmap = false
          await showAlert('此區域尚未上傳熱點圖資，請至管理面板設定熱點圖層。', '熱點圖層', this.isDarkMode)
          return
        }
        
        // 確保 proj4 在全局可用
        if (!window.proj4) {

          window.proj4 = proj4
        }
        
        // 動態導入所需庫
        const georasterModule = await import('georaster')
        const parseGeoraster = georasterModule.default || georasterModule.parseGeoraster
        const GeoRasterLayer = (await import('georaster-layer-for-leaflet')).default
        if (!isCurrent()) return
        const response = await fetch(hotspotLayer.fileUrl)
        if (!isCurrent()) return
        if (!response.ok) {
          this.showDisasterHeatmap = false
          this.isLoadingHeatmap = false
          await showAlert(`熱點圖資載入失敗（${response.status}），請確認檔案是否已正確上傳。`, '熱點圖層', this.isDarkMode)
          return
        }
        const arrayBuffer = await response.arrayBuffer()
        if (!isCurrent()) return
        
        // 解析 GeoTIFF
        const georaster = await parseGeoraster(arrayBuffer)
        if (!isCurrent()) return
        
        // 自定義顏色映射函數：根據實際數據範圍設置最大值
        // 根據之前觀察，實際最大值約 1116，設置合理上限為 1500
        // 這樣可以讓顏色分布更合理，並能看到紅色
        const maxValue = 1500
        
        
        const customColorMap = (values) => {
          const value = values[0] // 假設單波段
          
          if (value === null || value === undefined || value <= 0) {
            return 'rgba(0, 0, 0, 0)' // 無資料或0：透明
          }
          
          // 將數據值映射到 0-100% 百分比
          // 使用 maxValue = 1500 作為 100%
          const percentage = (value / maxValue) * 100
          
          // 超過 100% 的值仍然顯示紅色
          if (percentage > 100) {
            return 'rgb(255, 0, 0)'
          }
          
          let r, g, b
          
          if (percentage <= 0) {
            // 0%: 透明
            return 'rgba(0, 0, 0, 0)'
          } else if (percentage <= 1) {
            // 0-1%: 從透明漸變到綠色
            const t = percentage / 1
            r = 0
            g = Math.round(255 * t)
            b = 0
            const alpha = t
            return `rgba(${r}, ${g}, ${b}, ${alpha})`
          } else if (percentage <= 50) {
            // 1-50%: 從綠色漸變到黃色
            const t = (percentage - 1) / 49
            r = Math.round(255 * t)
            g = 255
            b = 0
            return `rgb(${r}, ${g}, ${b})`
          } else {
            // 50-100%: 純紅色
            r = 255
            g = 0
            b = 0
            return `rgb(${r}, ${g}, ${b})`
          }
        }
        
        // 創建 GeoRasterLayer（顯式傳遞 proj4）
        
        // 準備 GeoRasterLayer 選項
        const layerOptions = {
          georaster: georaster,
          opacity: 0.7,
          pixelValuesToColorFn: customColorMap,
          resolution: 256,
          proj4: window.proj4, // 顯式傳遞 proj4
          debugLevel: 0 // 禁用除錯訊息
        }
        
        // 處理投影信息
        if (!georaster.projection || georaster.projection === 0) {
          georaster.projection = 3826
        } else if (georaster.projection === 32767) {
          // EPSG:32767 是非標準代碼，映射到 TWD97 (EPSG:3826)
          georaster.projection = 3826
        } else if (georaster.projection === 4326) {
        } else if (typeof georaster.projection === 'number') {
          // 檢查該投影是否已定義
          const epsgCode = `EPSG:${georaster.projection}`
          if (!window.proj4.defs(epsgCode)) {
            georaster.projection = 3826
          }
        } else {
          // 其他情況，強制使用 TWD97
          georaster.projection = 3826
        }
        
        
        this.heatmapTiffLayer = new GeoRasterLayer(layerOptions)
        
        this.heatmapTiffLayer.addTo(map)
        
      } catch (error) {
        if (!isCurrent()) return

        this.showDisasterHeatmap = false
        if (this.heatmapControl && this.heatmapControl.updateButton) {
          this.heatmapControl.updateButton()
        }
        await showAlert('熱點圖層載入發生錯誤，請稍後再試。', '熱點圖層', this.isDarkMode)
      } finally {
        if (requestId === this.heatmapRequestId) this.isLoadingHeatmap = false
      }
    },
    
    // 移除熱點圖 GeoTIFF
    removeHeatmapTiff() {
      this.heatmapRequestId += 1
      this.isLoadingHeatmap = false
      if (this.heatmapTiffLayer && this.$refs.projectMap?.map) {
        const map = this.$refs.projectMap.map
        if (map.hasLayer(this.heatmapTiffLayer)) {
          map.removeLayer(this.heatmapTiffLayer)
        }
        this.heatmapTiffLayer = null
      }
    },
    // 移除單個告警燈號標記
    removeAlertLightMarker(locationKey) {
      const index = this.alertLightMarkers.findIndex(({ data }) => {
        const key = `${parseFloat(data.longitude).toFixed(7)},${parseFloat(data.latitude).toFixed(7)}`;
        return key === locationKey;
      });
      
      if (index !== -1) {
        const { marker } = this.alertLightMarkers[index];
        if (this.$refs.projectMap?.map && this.$refs.projectMap.map.hasLayer(marker)) {
          this.$refs.projectMap.map.removeLayer(marker);
        }
        this.alertLightMarkers.splice(index, 1);
      }
    },
    // 更新告警燈號標記的可見性和大小
    updateAlertLightMarkersVisibility() {
      if (!this.$refs.projectMap?.map) return;
      
      const map = this.$refs.projectMap.map;
      const currentZoom = map.getZoom();
      const shouldShow = currentZoom >= 16 && currentZoom <= 20;
      
      this.alertLightMarkers.forEach(({ marker, data }) => {
        if (shouldShow) {
          marker.setIcon(this.alertLightIcon(data, currentZoom));
          
          if (!map.hasLayer(marker)) {
            marker.addTo(map);
          }
        } else {
          if (map.hasLayer(marker)) {
            map.removeLayer(marker);
          }
        }
      });
    },
    // 獲取燈號等級名稱
    getLevelName(level) {
      const nameMap = {
        'green': '預警綠燈',
        'yellow': '預警黃燈',
        'red': '預警紅燈'
      };
      return nameMap[level] || '預警綠燈';
    },
    // 生成告警燈號說明文字
    generateAlertLightDescription(lightData) {
      const light = this.currentAlertLights.find(row => row.light_id === lightData.light_id) || lightData;
      const visual = this.alertLightVisual(light);
      const popup = document.createElement('div');
      popup.className = 'space-y-1';
      const title = document.createElement('strong');
      title.textContent = '告警燈號位置';
      popup.append(title);
      for (const [label, value] of [
        ['路線', light.road_section], ['里程數', light.mileage],
        ['燈號等級', visual.external ? externalLightLabel(visual.currentLevel) : this.getLevelName(visual.currentLevel)],
        ['設置時間', light.created_at ? formatDateTime(light.created_at) : null]
      ]) {
        const line = document.createElement('div');
        line.textContent = `${label}：${value || '-'}`;
        popup.append(line);
      }
      if (this.canEdit && light.light_id && light.region_id === this.selectedRegionId && this.$refs.chartDataPanel?.damanLightEnabled) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'px-2 py-1 mt-2 rounded border border-slate-300';
        button.textContent = visual.external ? '編輯外部來源' : '設定外部來源';
        button.addEventListener('click', event => {
          event.stopPropagation();
          if (light.region_id === this.selectedRegionId) this.alertSourceTarget = light;
        });
        popup.append(button);
      }
      return popup;
    },
    // 處理例行巡查點擊
    handleRoutineInspectionClick(longitude, latitude, props) {
      this.currentInspectionPoint = {
        longitude,
        latitude,
        roadSection: props.公路編 || '',
        mileage: props.里程數 || '',
        location: `${props.縣市別 || ''} ${props.鄉鎮區 || ''} ${props.村里 || ''}`
      };
      this.currentInspectionViewType = 'routine';
      this.showInspectionRecordsView = true;
    },
    // 處理特別巡查點擊
    handleSpecialInspectionClick(longitude, latitude, props) {
      this.currentInspectionPoint = {
        longitude,
        latitude,
        roadSection: props.公路編 || '',
        mileage: props.里程數 || '',
        location: `${props.縣市別 || ''} ${props.鄉鎮區 || ''} ${props.村里 || ''}`
      };
      this.currentInspectionViewType = 'special';
      this.showInspectionRecordsView = true;
    },
    // 處理巡查記錄保存成功
    async handleInspectionSuccess(data) {
      
      // 刷新熱力圖
      await this.refreshDisasterHeatmap();
      
      // 關閉功能彈窗後，重新打開里程點彈窗
      this.reopenMileagePopup();
    },
    // 處理巡查記錄更新（從 InspectionRecordsView）
    async handleRecordUpdated() {
      await this.refreshDisasterHeatmap();
    },
    // 刷新災害熱力圖
    async refreshDisasterHeatmap() {
      if (!this.selectedRegionId && !this.selectedRegionCode) {
        return;
      }
      
      // 重新載入災害數量統計（优先使用 region_id）
      if (this.selectedRegionId) {
        await this.loadDisasterCounts(this.selectedRegionId);
      } else {
        await this.loadDisasterCounts(this.selectedRegionCode);
      }
      
      // 重新渲染熱力圖標記
      if (this.currentRoadLayer) {
        // 從 currentRoadLayer 獲取 GeoJSON 數據
        const geojsonData = {
          type: 'FeatureCollection',
          features: []
        };
        
        this.currentRoadLayer.eachLayer((layer) => {
          if (layer.feature) {
            geojsonData.features.push(layer.feature);
          }
        });
        
        if (geojsonData.features.length > 0) {
          this.renderDisasterHeatmapMarkers(geojsonData);
        }
      }
    },
    // 設置點位顏色
    async setPointColor(color) {
      // 检查是否选中了点位和地区（region_id 或 region_code 至少有一个）
      if (!this.selectedPoint || (!this.selectedRegionId && !this.selectedRegionCode)) {
        return;
      }
      
      // 保存當前地圖縮放層級和中心點
      const map = this.$refs.projectMap?.map;
      let currentZoom = null;
      let currentCenter = null;
      if (map) {
        currentZoom = map.getZoom();
        currentCenter = map.getCenter();
      }
      
      try {
        // 优先使用 region_id
        const apiPath = this.selectedRegionId
          ? `/api/warning-regions/id/${this.selectedRegionId}/point-colors`
          : `/api/warning-regions/${this.selectedRegionCode}/point-colors`;
        
        
        const result = await this.$api.post(apiPath.replace(/^\/api/, ''),
          {
            longitude: this.selectedPoint.longitude,
            latitude: this.selectedPoint.latitude,
            roadSection: this.selectedPoint.roadSection,
            mileage: this.selectedPoint.mileage,
            pointColor: color
          }
        );
        
        if (result.success) {
          // 更新本地顏色映射
          const key = `${parseFloat(this.selectedPoint.longitude).toFixed(7)},${parseFloat(this.selectedPoint.latitude).toFixed(7)}`;
          this.pointColorMap[key] = color;
          
          // 重新渲染地圖以更新顏色（保持縮放層級）
          if (this.selectedRegionCode) {
            await this.updateMapForRegion(this.selectedRegionCode, true);
          }
          
          // 恢復地圖縮放層級和中心點
          if (map && currentZoom !== null && currentCenter !== null) {
            map.setView(currentCenter, currentZoom, {
              animate: false
            });
          }
          
          this.showColorPicker = false;
          this.selectedPoint = null;
          // 重新打開里程點彈窗
          this.reopenMileagePopup();
        }
      } catch (error) {

        await showAlert('設置顏色失敗：' + (error.response?.data?.message || error.message), '錯誤', this.isDarkMode);
      }
    },
    // 調整地圖視圖以顯示路線數據
    fitMapToRoadData(geojsonData) {
      if (!this.$refs.projectMap || !this.$refs.projectMap.map) {
        return;
      }
      
      const map = this.$refs.projectMap.map;
      
      // 計算所有點的邊界
      let minLat = Infinity, maxLat = -Infinity;
      let minLng = Infinity, maxLng = -Infinity;
      
      geojsonData.features.forEach(feature => {
        if (feature.geometry && feature.geometry.coordinates) {
          const [lng, lat] = feature.geometry.coordinates;
          minLat = Math.min(minLat, lat);
          maxLat = Math.max(maxLat, lat);
          minLng = Math.min(minLng, lng);
          maxLng = Math.max(maxLng, lng);
        }
      });
      
      // 如果找到有效的邊界，調整地圖視圖
      if (minLat !== Infinity && maxLat !== -Infinity && 
          minLng !== Infinity && maxLng !== -Infinity) {
        const bounds = [[minLat, minLng], [maxLat, maxLng]];
        map.fitBounds(bounds, {
          padding: [50, 50], // 邊距
          maxZoom: 16 // 最大縮放級別
        });
        
      }
    },
    // 將里程數轉換為數值（用於排序）
    parseMileageToNumber(mileage) {
      if (!mileage) return 0;
      const str = String(mileage).trim();
      // 處理 "022K+500" 格式
      const match1 = str.match(/^0*(\d+)K\+(\d+)$/);
      if (match1) {
        const km = parseInt(match1[1]);
        const meter = parseInt(match1[2]);
        return km + meter / 1000;
      }
      // 處理 "22.5K" 格式
      const match2 = str.match(/(\d+\.?\d*)K/);
      if (match2) {
        return parseFloat(match2[1]);
      }
      // 處理純數字
      const num = parseFloat(str);
      return isNaN(num) ? 0 : num;
    },
    // 處理導航到指定里程點
    handleNavigateToPoint(newPointInfo) {
      this.currentInspectionPoint = newPointInfo;
      // 觸發 InspectionRecordsView 重新載入記錄
        this.$nextTick(() => {
        // 通過 key 強制重新渲染 InspectionRecordsView
        this.inspectionViewKey = Date.now();
      });
    },
    // 導航到相鄰里程點（在 popup 中使用）
    navigateToAdjacentPoint(currentLayer, currentIndex, direction) {
      if (!this.currentMileagePoints || this.currentMileagePoints.length === 0) {
        return;
      }
      
      const newIndex = currentIndex + direction;
      if (newIndex < 0 || newIndex >= this.currentMileagePoints.length) {
        return;
      }
      
      const targetPoint = this.currentMileagePoints[newIndex];
      if (!targetPoint) {
        return;
      }
      
      // 清除保存的彈窗 layer（因為要切換到新的里程點）
      this.currentMileagePopupLayer = null;
      
      // 關閉當前 popup
      currentLayer.closePopup();
      
      // 找到目標里程點的 layer
      const map = this.$refs.projectMap?.map;
      if (!map || !this.currentRoadLayer) {
        return;
      }
      
      // 在地圖圖層中查找目標里程點的 layer
      let targetLayer = null;
      this.currentRoadLayer.eachLayer((layer) => {
        if (layer.feature && layer.feature.properties) {
          const layerMileage = String(layer.feature.properties.里程數 || '').trim();
          const targetMileage = String(targetPoint.mileage || '').trim();
          if (layerMileage === targetMileage) {
            targetLayer = layer;
          }
        }
      });
      
      if (targetLayer && targetPoint.coordinates && targetPoint.coordinates.length === 2) {
        const [lng, lat] = targetPoint.coordinates;
        
        // 保存新的彈窗 layer
        this.currentMileagePopupLayer = targetLayer;
        
        // 先打開 popup（不移動地圖，避免畫面跳動）
        targetLayer.openPopup();
        
        // 檢查 popup 是否在地圖可見區域內
        const popup = targetLayer.getPopup();
        if (popup) {
          // 使用 Leaflet 的 autoPan 功能，但只在必要時移動地圖
          // 這樣可以減少不必要的畫面跳動
          const popupElement = popup.getElement();
          if (popupElement) {
            // 等待 popup 渲染完成
            requestAnimationFrame(() => {
              const popupRect = popupElement.getBoundingClientRect();
              const mapContainer = map.getContainer();
              const mapRect = mapContainer.getBoundingClientRect();
              
              // 檢查 popup 是否超出地圖邊界
              const padding = 20; // 邊距
              const isOutOfBounds = 
                popupRect.left < mapRect.left + padding ||
                popupRect.right > mapRect.right - padding ||
                popupRect.top < mapRect.top + padding ||
                popupRect.bottom > mapRect.bottom - padding;
              
              // 只有在 popup 超出邊界時才移動地圖
              if (isOutOfBounds) {
                // 計算目標點在地圖容器中的位置
                const targetPointPixel = map.latLngToContainerPoint([lat, lng]);
                const mapCenterPixel = map.latLngToContainerPoint(map.getCenter());
                
                // 計算需要移動的距離，使 popup 完全可見
                let offsetX = 0;
                let offsetY = 0;
                
                if (popupRect.left < mapRect.left + padding) {
                  offsetX = (mapRect.left + padding) - popupRect.left;
                } else if (popupRect.right > mapRect.right - padding) {
                  offsetX = (mapRect.right - padding) - popupRect.right;
                }
                
                if (popupRect.top < mapRect.top + padding) {
                  offsetY = (mapRect.top + padding) - popupRect.top;
                } else if (popupRect.bottom > mapRect.bottom - padding) {
                  offsetY = (mapRect.bottom - padding) - popupRect.bottom;
                }
                
                // 如果有偏移，調整地圖中心
                if (offsetX !== 0 || offsetY !== 0) {
                  const currentCenter = map.getCenter();
                  const pixelOffset = map.latLngToContainerPoint(currentCenter);
                  const newPixelPoint = L.point(
                    pixelOffset.x - offsetX,
                    pixelOffset.y - offsetY
                  );
                  const newCenter = map.containerPointToLatLng(newPixelPoint);
                  map.setView(newCenter, map.getZoom(), {
                    animate: true,
                    duration: 0.2
                  });
                }
              }
            });
          }
        }
      } else if (targetLayer) {
        // 如果沒有座標，直接打開 popup
        targetLayer.openPopup();
      }
    },
    // 處理顏色選擇器關閉
    handleColorPickerClose() {
      this.showColorPicker = false;
      // 重新打開里程點彈窗
      this.reopenMileagePopup();
    },
    // 處理例行巡查模態框關閉
    handleRoutineInspectionModalClose() {
      this.showRoutineInspectionModal = false;
      // 重新打開里程點彈窗
      this.reopenMileagePopup();
    },
    // 處理特別巡查模態框關閉
    handleSpecialInspectionModalClose() {
      this.showSpecialInspectionModal = false;
      // 重新打開里程點彈窗
      this.reopenMileagePopup();
    },
    // 處理巡查記錄瀏覽頁面關閉
    handleInspectionRecordsViewClose() {
      this.showInspectionRecordsView = false;
      // 重新打開里程點彈窗
      this.reopenMileagePopup();
    },
    // 重新打開里程點彈窗
    reopenMileagePopup() {
      if (this.currentMileagePopupLayer) {
        // 使用 setTimeout 確保在下一幀執行，避免與其他動畫衝突
        setTimeout(() => {
          if (this.currentMileagePopupLayer) {
            // 重新生成彈窗內容（以更新按鈕文字）
            const feature = this.currentMileagePopupLayer.feature;
            if (feature) {
              const props = feature.properties || {};
              const [lng, lat] = feature.geometry.coordinates;
              
              // 檢查該位置是否已設置告警燈號
              const locationKey = `${parseFloat(lng).toFixed(7)},${parseFloat(lat).toFixed(7)}`;
              const hasAlertLight = !!this.alertLightMap[locationKey];
              const alertLightBtnText = hasAlertLight ? '取消告警燈號設置' : '告警燈號設置';
              const alertLightBtnColor = hasAlertLight ? '#ef4444' : '#3b82f6';
              const alertLightBtnHoverColor = hasAlertLight ? '#dc2626' : '#2563eb';
              
              // 重新生成彈窗內容（這裡只更新按鈕部分，其他部分保持不變）
              // 由於彈窗內容較複雜，我們直接重新打開，Leaflet 會使用之前設置的內容
              // 但為了更新按鈕，我們需要重新設置 popup 內容
              this.currentMileagePopupLayer.openPopup();
            } else {
              this.currentMileagePopupLayer.openPopup();
            }
          }
        }, 100);
      }
    },
    // 處理告警燈號面板關閉
    handleAlertLightPanelClose() {
      this.showAlertLightStatusPanel = false;
      this.refreshMapSize();
    },
    toggleAlertLightPanel() {
      this.showAlertLightStatusPanel = !this.showAlertLightStatusPanel;
      this.refreshMapSize();
    },
    normalizeAlertLevel(level) {
      const normalized = String(level || 'green').toLowerCase();
      if (normalized.includes('red') || normalized.includes('紅')) return 'red';
      if (normalized.includes('yellow') || normalized.includes('黃')) return 'yellow';
      return 'green';
    },
    refreshMapSize() {
      this.$nextTick(() => {
        window.setTimeout(() => {
          this.$refs.projectMap?.map?.invalidateSize();
        }, 80);
      });
    },
    handleMonitorStatusChanged(summary) {
      this.monitorStatusSummary = Array.isArray(summary) ? summary : [];
    },
    formatIncidentTime(value) {
      if (!value) return this.lastKnownUpdate || '即時';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return String(value).slice(0, 5) || '即時';
      return date.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
    },
    openIncidentRecord(incident) {
      if (incident?.light) {
        this.handleAlertLightClick(incident.light);
      }
      this.showInspectionRecordsView = true;
      this.currentInspectionViewType = 'special';
      this.inspectionViewKey = Date.now();
    },
    // 處理告警燈號點擊（從狀態面板）
    handleAlertLightClick(light) {
      // 定位到該告警燈號的位置
      if (this.$refs.projectMap?.map && light.latitude && light.longitude) {
        const lat = parseFloat(light.latitude);
        const lng = parseFloat(light.longitude);
        this.$refs.projectMap.map.setView([lat, lng], 17, {
          animate: true,
          duration: 0.5
        });
      }
    }
  }
}
</script>

<style scoped>
.warning-layer-error { position: absolute; top: 44px; left: 12px; right: 12px; z-index: 500; margin: 0; padding: 8px; font-size: 12px; color: #991b1b; background: #fef2f2; overflow-wrap: anywhere; }
/* ── EarlyWarning 主版面：異常優先、空間定位、快速下鑽 ── */
.ew-root {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  height: 100%;
  padding: 10px;
  gap: 8px;
  overflow: hidden;
  box-sizing: border-box;
}

.ew-light {
  background: #eef4f8;
}

.ew-dark {
  background: #020617;
}

.ew-region {
  min-height: 0;
  padding: 8px 10px;
  border: 1px solid;
  border-radius: 6px;
}

.ew-light .ew-region {
  background: #ffffff;
  border-color: #dfe8ef;
}

.ew-dark .ew-region {
  background: #0f172a;
  border-color: #1e293b;
}

.ew-workspace {
  display: grid;
  grid-template-columns: minmax(360px, 4fr) minmax(520px, 6fr);
  gap: 10px;
  min-height: 0;
  overflow: hidden;
}

.ew-main {
  position: relative;
  display: grid;
  grid-template-rows: auto 66px minmax(0, 1fr);
  gap: 8px;
  min-height: 0;
  overflow: hidden;
}

.ew-command-bar {
  display: grid;
  grid-template-columns: auto minmax(180px, 1fr) auto;
  align-items: center;
  gap: 12px;
  min-height: 50px;
  padding: 0 12px;
  border: 1px solid #d5e1ea;
  border-radius: 6px;
  background: #ffffff;
}

.ew-command-bar.is-dark {
  border-color: #1e293b;
  background: #0f172a;
}

.risk-led {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: #94a3b8;
}

.ew-command-bar.is-normal .risk-led {
  background: #22c55e;
  box-shadow: 0 0 0 5px rgba(34, 197, 94, 0.12);
}

.ew-command-bar.is-medium .risk-led {
  background: #f59e0b;
  box-shadow: 0 0 0 5px rgba(245, 158, 11, 0.14);
}

.ew-command-bar.is-high .risk-led {
  background: #ef4444;
  box-shadow: 0 0 0 5px rgba(239, 68, 68, 0.14);
}

.risk-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.risk-copy span {
  color: #64748b;
  font-size: 11px;
  font-weight: 800;
}

.risk-copy strong {
  overflow: hidden;
  color: #0f172a;
  font-size: 17px;
  font-weight: 850;
  line-height: 1.1;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ew-command-bar.is-dark .risk-copy strong {
  color: #f8fafc;
}

.risk-facts {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  min-width: 0;
}

.risk-facts span {
  min-height: 28px;
  padding: 6px 9px;
  border: 1px solid #dbe3ea;
  border-radius: 4px;
  color: #475569;
  font-size: 11px;
  font-weight: 750;
  white-space: nowrap;
}

.ew-command-bar.is-dark .risk-facts span {
  border-color: #26384d;
  color: #cbd5e1;
}

.ew-priority-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  min-height: 0;
}

.priority-card {
  display: grid;
  align-content: center;
  gap: 4px;
  min-width: 0;
  padding: 7px 10px;
  border: 1px solid #d5e1ea;
  border-radius: 6px;
  background: #ffffff;
}

.priority-card.is-dark {
  border-color: #1e293b;
  background: #0f172a;
}

.priority-card span,
.priority-card small {
  overflow: hidden;
  color: #64748b;
  font-size: 11px;
  font-weight: 750;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.priority-card strong {
  color: #0f172a;
  font-size: 19px;
  font-weight: 850;
  line-height: 1.05;
}

.priority-card.is-dark strong {
  color: #f8fafc;
}

.priority-card.is-normal strong {
  color: #16a34a;
}

.priority-card.is-medium strong {
  color: #d97706;
}

.priority-card.is-high strong {
  color: #dc2626;
}

.priority-card.is-dark.is-normal strong {
  color: #4ade80;
}

.priority-card.is-dark.is-medium strong {
  color: #fbbf24;
}

.priority-card.is-dark.is-high strong {
  color: #f87171;
}

.ew-map,
.ew-trends,
.ew-chart-rail {
  position: relative;
  min-height: 0;
  overflow: hidden;
}

.ew-trends {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
}

.ew-dashboard-title,
.ew-map-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 34px;
  padding: 0 10px;
  border: 1px solid #d5e1ea;
  border-bottom: 0;
  border-radius: 6px 6px 0 0;
  background: #f8fafc;
}

.ew-dashboard-title.is-dark,
.ew-map-title.is-dark {
  border-color: #1e293b;
  background: #0f172a;
}

.ew-dashboard-title span,
.ew-map-title span {
  color: #0f172a;
  font-size: 13px;
  font-weight: 800;
}

.ew-dashboard-title.is-dark span,
.ew-map-title.is-dark span {
  color: #f8fafc;
}

.ew-dashboard-title small,
.ew-map-title small {
  overflow: hidden;
  color: #64748b;
  font-size: 11px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ew-dashboard-title.is-dark small,
.ew-map-title.is-dark small {
  color: #94a3b8;
}

.ew-map {
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr);
  border: 1px solid #cbd8e3;
  border-radius: 6px;
}

.ew-dark .ew-map {
  border-color: #1e293b;
}

.ew-map-ops {
  display: grid;
  gap: 4px;
  padding: 5px 8px;
  border-top: 1px solid #d5e1ea;
  border-bottom: 1px solid #d5e1ea;
  background: #f8fafc;
}

.ew-map-ops.is-dark {
  border-color: #1e293b;
  background: #0f172a;
}

.map-tool-row {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
}

.map-tool {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-width: 0;
  min-height: 30px;
  padding: 0 8px;
  border: 1px solid #cbd8e3;
  border-radius: 4px;
  background: #ffffff;
  color: #334155;
  font-size: 11px;
  font-weight: 800;
  transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
}

.map-tool:hover {
  border-color: #3b82f6;
  color: #0f172a;
}

.map-tool.is-active {
  border-color: #2563eb;
  background: #dbeafe;
  color: #1d4ed8;
}

.map-tool.is-loading {
  cursor: wait;
}

.ew-map-ops.is-dark .map-tool {
  border-color: #334155;
  background: #111827;
  color: #cbd5e1;
}

.ew-map-ops.is-dark .map-tool:hover {
  border-color: #60a5fa;
  color: #f8fafc;
}

.ew-map-ops.is-dark .map-tool.is-active {
  border-color: #60a5fa;
  background: rgba(37, 99, 235, 0.22);
  color: #bfdbfe;
}

.tool-label,
.map-tool strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.light-counts {
  display: inline-grid;
  grid-template-columns: repeat(3, 20px);
  gap: 4px;
  flex: 0 0 auto;
}

.light-count {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 20px;
  border: 1px solid rgba(255, 255, 255, 0.65);
  border-radius: 999px;
  color: #ffffff;
  font-size: 10px;
  line-height: 1;
  box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.08);
}

.light-count.is-red {
  background: #dc2626;
}

.light-count.is-yellow {
  background: #d97706;
}

.light-count.is-green {
  background: #16a34a;
}

.map-light-strip {
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  overflow: hidden;
}

.ew-map-main .map-light-strip {
  display: none;
}

.light-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 120px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid #d8e1ea;
  border-radius: 999px;
  background: #ffffff;
  color: #475569;
  font-size: 11px;
  font-weight: 700;
}

.light-chip span:last-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.light-chip:hover {
  border-color: #94a3b8;
  color: #0f172a;
}

.ew-map-ops.is-dark .light-chip {
  border-color: #334155;
  background: #111827;
  color: #cbd5e1;
}

.light-dot {
  width: 8px;
  height: 8px;
  flex: 0 0 8px;
  border-radius: 999px;
}

.light-chip.is-red .light-dot {
  background: #dc2626;
}

.light-chip.is-yellow .light-dot {
  background: #d97706;
}

.light-chip.is-green .light-dot {
  background: #16a34a;
}

.light-chip.is-unknown .light-dot {
  background: #78818b;
}

.light-more,
.light-empty {
  flex: 0 0 auto;
  color: #64748b;
  font-size: 11px;
  font-weight: 800;
}

.ew-map-ops.is-dark .light-more,
.ew-map-ops.is-dark .light-empty {
  color: #94a3b8;
}

.ew-map-pad {
  min-height: 0;
  border-radius: 6px;
  box-shadow: none;
}

.ew-dark .ew-map-pad {
  box-shadow: none;
}

.ew-map-frame {
  border-radius: 4px;
}

.early-warning-card {
  height: 100%;
  min-height: 0;
  overflow: hidden;
  padding: 8px;
  border: 1px solid #d5e1ea;
  border-radius: 0 0 6px 6px;
  background: rgba(255, 255, 255, 0.92);
  box-shadow: none;
}

.ew-dark .early-warning-card {
  border-color: #1e293b;
  background: rgba(15, 23, 42, 0.96);
}

.ew-dashboard :deep(.chart-data-panel) {
  height: 100%;
  min-height: 0;
}

.ew-dashboard :deep(.command-grid) {
  height: clamp(720px, calc(100vh - 250px), 900px);
  min-height: 720px;
}

.ew-trends :deep(.chart-data-panel) {
  height: 100%;
  min-height: 0;
}

.ew-trends :deep(.command-grid) {
  height: 100%;
  min-height: 0;
}

.ew-chart-rail {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  border: 1px solid #cbd8e3;
  border-radius: 6px;
  background: #ffffff;
}

.ew-chart-rail.is-dark {
  border-color: #1e293b;
  background: #0f172a;
}

.chart-empty-state {
  display: grid;
  place-items: center;
  align-content: center;
  gap: 8px;
  min-height: 100%;
  padding: 24px;
  color: #94a3b8;
  text-align: center;
}

.chart-empty-state span {
  color: #64748b;
  font-size: 18px;
  font-weight: 800;
}

.chart-empty-state p {
  max-width: 320px;
  color: #64748b;
  font-size: 13px;
  line-height: 1.6;
}

.ew-chart-rail.is-dark .chart-empty-state p,
.ew-chart-rail.is-dark .chart-empty-state span {
  color: #94a3b8;
}

.ew-chart-rail :deep(.chart-data-panel) {
  height: 100%;
  min-height: 0;
}

.ew-chart-rail :deep(.command-grid) {
  height: 100%;
  min-height: 0;
}

.ew-chart-rail :deep(.monitor-card),
.ew-chart-rail :deep(.monitor-card-body),
.ew-chart-rail :deep(.trend-board) {
  min-height: 0;
  overflow: hidden;
}

.ew-dashboard :deep(.monitor-card) {
  min-height: 0;
}

.ew-dashboard :deep(.trend-board) {
  min-height: 0;
}

@media (max-width: 1024px) {
  .ew-root {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto auto;
    overflow-y: auto;
  }

  .ew-workspace {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(520px, 48vh) minmax(720px, 1fr);
    min-width: 0;
    overflow: visible;
  }

  .ew-main {
    min-width: 0;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto auto minmax(360px, 1fr);
  }

  .ew-chart-rail {
    min-width: 0;
    grid-template-columns: minmax(0, 1fr);
  }

  .ew-chart-rail :deep(.monitor-card) {
    min-height: 420px;
  }

  .ew-command-bar {
    grid-template-columns: auto minmax(0, 1fr);
  }

  .risk-facts {
    grid-column: 1 / -1;
    justify-content: flex-start;
    overflow-x: auto;
  }

  .ew-priority-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .ew-dashboard :deep(.command-grid) {
    height: auto;
    min-height: 0;
  }
}

/* card：邊框取代陰影，更俐落 */
.card {
  background-color: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  padding: 1rem;
  box-shadow: 0 10px 24px rgba(15, 45, 71, 0.06);
}

.dark .card {
  background-color: #0f172a;
  border-color: #1e293b;
  box-shadow: 0 10px 24px rgba(0, 0, 0, 0.24);
}

.dark .text-gray-900 {
  color: #f1f5f9;
}

/* 模態框動畫 */
.modal-enter-active,
.modal-leave-active {
  transition: opacity 0.3s ease;
}

.modal-enter-active .relative,
.modal-leave-active .relative {
  transition: transform 0.3s ease, opacity 0.3s ease;
}

.modal-enter-from,
.modal-leave-to {
  opacity: 0;
}

.modal-enter-from .relative,
.modal-leave-to .relative {
  transform: scale(0.95);
  opacity: 0;
}

/* 里程標籤樣式 */
:deep(.mileage-tooltip) {
  background-color: rgba(255, 255, 255, 0.95) !important;
  color: #1f2937 !important;
  border: 1px solid rgba(0, 0, 0, 0.1) !important;
  border-radius: 4px !important;
  padding: 2px 6px !important;
  font-size: 11px !important;
  font-weight: 600 !important;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2) !important;
  white-space: nowrap !important;
}

:deep(.mileage-tooltip::before) {
  border-top-color: rgba(0, 0, 0, 0.1) !important;
}
</style>
