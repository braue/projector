// The tool registry — the Tools rail renders this list, and adding a tool to
// the pane is one entry here plus its component. Tools are global utilities:
// they take inputs dragged in from the project tree (or from disk), and
// their outputs drag back onto a tree folder to be kept.

import type { ComponentType } from 'react'

import {
  CpuIcon,
  DatabaseIcon,
  DriveDownloadIcon,
  FileCodeIcon,
  MonitorCheckIcon,
  PenToolIcon,
  SheetIcon,
  SlidersIcon,
  TerminalIcon,
} from '../components/workbench/icons'

import { DacInitTool } from './DacInitTool'
import { DacsimTool } from './DacsimTool'
import { DwgenTool } from './DwgenTool'
import { FatSheetsTool } from './FatSheetsTool'
import { HmiTesterTool } from './HmiTesterTool'
import { QuicksetTool } from './QuicksetTool'
import { RtacExportTool } from './RtacExportTool'
import { SelTerminalTool } from './SelTerminalTool'
import { SwsetTool } from './SwsetTool'

/** Every tool component gets the open project and whether it is the visible
 *  tool (opened tools stay mounted while hidden). Inputs come from the tree
 *  by drag, not from the open project (lib/treeDrag). */
export interface ToolProps {
  project: string
  active: boolean
}

export interface ToolDef {
  id: string
  label: string
  /** One line for the Tools landing card: what goes in, what comes out. */
  description: string
  icon: ComponentType<{ size?: number }>
  component: ComponentType<ToolProps>
}

export const TOOLS: ToolDef[] = [
  { id: 'hmi', label: 'HMI Tag Tester', icon: MonitorCheckIcon, component: HmiTesterTool,
    description: 'Audit a Diagram Builder project for tags that were never imported, and for duplicates.' },
  { id: 'terminal', label: 'SEL Terminal', icon: TerminalIcon, component: SelTerminalTool,
    description: 'A live ASCII session to a relay, with command history.' },
  { id: 'swset', label: 'Switch Settings', icon: SlidersIcon, component: SwsetTool,
    description: 'Edit a SEL-273x configuration XML in place and generate the updated file.' },
  { id: 'quickset', label: 'QuickSet Extract', icon: DatabaseIcon, component: QuicksetTool,
    description: 'Read a QuickSet database backup without restoring it: devices, connections, settings.' },
  { id: 'rtac-export', label: 'RTAC Exporter', icon: DriveDownloadIcon, component: RtacExportTool,
    description: 'Bulk-export AcRTAC database projects as XML or EXP.' },
  { id: 'dwgen', label: 'Drawing Generator', icon: PenToolIcon, component: DwgenTool,
    description: 'Connection drawings from an SEL part number, as PDFs and an AutoCAD bundle.' },
  { id: 'dacsim', label: 'DAC SIM Converter', icon: CpuIcon, component: DacsimTool,
    description: 'Build simulator projects (Remote IO and SIM Master) from DAC exports in a project.' },
  { id: 'dacinit', label: 'CLECO DAC Inits', icon: FileCodeIcon, component: DacInitTool,
    description: 'Generate the init blocks for devices added to a DAC and save them as a new version.' },
  { id: 'fatsheets', label: 'Automatic FAT → Excel', icon: SheetIcon, component: FatSheetsTool,
    description: "Fill a FAT workbook's checkout sheets from the simulator's automatic-FAT report." },
]
