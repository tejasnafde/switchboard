// First, so the cold reopen marks count from the bundle start.
import './src/lib/perf-marks'
import { registerRootComponent } from 'expo'
import App from './App'

registerRootComponent(App)
