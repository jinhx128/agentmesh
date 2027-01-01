type IconProps = { size?: number; className?: string };

export function MessageStatusIcon({ size = 16, className, blocked = false }: IconProps & { blocked?: boolean }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <circle cx="10" cy="10" r="7" stroke="currentColor" strokeWidth="1.5"/>
    {blocked ? <path d="M10 6v4.5m0 3v.1" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/> : <path d="M10 5.8v4.4l2.8 1.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>}
  </svg>;
}

export function SendMessageIcon({ size = 15 }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 15.5V4.5M5.5 9 10 4.5 14.5 9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>;
}

export function ChevronIcon({ size = 16, className, open = false }: IconProps & { open?: boolean }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true" style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}>
    <path d="m7.5 4.5 5 5.5-5 5.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

export function FolderIcon({ size = 17, className, open = false }: IconProps & { open?: boolean }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d={open ? "M2.5 6.25h5l1.4 1.5h8.6l-1.7 7.5H4.2L2.5 6.25Z" : "M2.5 5.7c0-.7.55-1.2 1.2-1.2h3.1l1.55 1.65h6.45c.67 0 1.2.53 1.2 1.2v6.45c0 .66-.53 1.2-1.2 1.2H3.7c-.65 0-1.2-.54-1.2-1.2V5.7Z"} fill="currentColor" opacity=".16"/>
    <path d={open ? "M2.5 6.25h5l1.4 1.5h8.6l-1.7 7.5H4.2L2.5 6.25Z" : "M2.5 5.7c0-.7.55-1.2 1.2-1.2h3.1l1.55 1.65h6.45c.67 0 1.2.53 1.2 1.2v6.45c0 .66-.53 1.2-1.2 1.2H3.7c-.65 0-1.2-.54-1.2-1.2V5.7Z"} stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round"/>
  </svg>;
}

export function SearchIcon({ size = 20 }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
    <circle cx="10.5" cy="10.5" r="7"/>
    <path d="m16 16 5 5" strokeLinecap="round"/>
  </svg>;
}

export function FileIcon({ size = 17, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M5.1 2.6h6.15l3.65 3.7v10.05c0 .58-.47 1.05-1.05 1.05H5.1c-.58 0-1.05-.47-1.05-1.05V3.65c0-.58.47-1.05 1.05-1.05Z" fill="currentColor" opacity=".12"/>
    <path d="M5.1 2.6h6.15l3.65 3.7v10.05c0 .58-.47 1.05-1.05 1.05H5.1c-.58 0-1.05-.47-1.05-1.05V3.65c0-.58.47-1.05 1.05-1.05Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round"/>
    <path d="M11.1 2.75V6.4h3.55M6.6 9.15h5.8M6.6 12h4.55" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

/** Fixed preview affordance. Its silhouette never changes with panel state. */
export function PreviewIcon({ size = 18, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 22 22" fill="none" aria-hidden="true">
    <path d="M2.5 11s3.2-5.2 8.5-5.2 8.5 5.2 8.5 5.2-3.2 5.2-8.5 5.2S2.5 11 2.5 11Z" stroke="currentColor" strokeWidth="1.55" strokeLinejoin="round"/>
    <circle cx="11" cy="11" r="2.55" stroke="currentColor" strokeWidth="1.55"/>
  </svg>;
}

/** Attachment preview affordance, mirroring the conversation preview toggle. */
export function AttachmentIcon({ size = 18, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

export function FilesPanelIcon({ size = 18, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 22 22" fill="none" aria-hidden="true">
    <rect x="2.5" y="3.5" width="17" height="15" rx="2.6" stroke="currentColor" strokeWidth="1.55"/>
    <path d="M7.2 3.8v14.4M10 7h6.2M10 10.2h6.2M10 13.4h4.1" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round"/>
  </svg>;
}

/** Collapses or restores the record detail column, mirroring the files panel toggle. */
export function DetailPanelIcon({ size = 18, className, collapsed = false }: IconProps & { collapsed?: boolean }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 22 22" fill="none" aria-hidden="true">
    <rect x="2.5" y="3.5" width="17" height="15" rx="2.6" stroke="currentColor" strokeWidth="1.55"/>
    <path d="M13.4 3.5h3.5a2.6 2.6 0 0 1 2.6 2.6v9.8a2.6 2.6 0 0 1-2.6 2.6h-3.5z" fill="currentColor" opacity={collapsed ? 0 : ".14"}/>
    <path d="M13.4 3.8v14.4" stroke="currentColor" strokeWidth="1.45"/>
    <path d={collapsed ? "M10.6 8.4 8.2 11l2.4 2.6" : "m9.4 8.4 2.4 2.6-2.4 2.6"} stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

export function RefreshIcon({ size = 16, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M15.6 8.2A6 6 0 1 0 16 11.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
    <path d="M15.9 4.2v4.1h-4.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

export function TrashIcon({ size = 16, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d="M4.4 5.9h11.2M8.1 5.9V4.5c0-.5.4-.9.9-.9h1.9c.5 0 .9.4.9.9v1.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="m6.2 5.9.6 8.8c0 .6.5 1.1 1.1 1.1h3.9c.6 0 1.1-.5 1.1-1.1l.6-8.8M8.8 8.7v4.1M11.2 8.7v4.1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

export function RecordsIcon({ size = 18, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <rect x="3.5" y="3.5" width="17" height="17" rx="3" stroke="currentColor" strokeWidth="1.6"/>
    <path d="M7.5 8h9M7.5 12h9M7.5 16h6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
  </svg>;
}

export function HomeIcon({ size = 18, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M4.5 10.5 12 4l7.5 6.5V20a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"/>
    <path d="M9.5 21v-6h5v6" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"/>
  </svg>;
}

export function SettingsIcon({ size = 18, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.6"/>
    <path d="M12 2.8l.7 2.1a7.6 7.6 0 0 1 1.8.7l2-1 1.9 1.9-1 2c.3.6.5 1.2.7 1.8l2.1.7v2.6l-2.1.7a7.6 7.6 0 0 1-.7 1.8l1 2-1.9 1.9-2-1a7.6 7.6 0 0 1-1.8.7l-.7 2.1h-2.6l-.7-2.1a7.6 7.6 0 0 1-1.8-.7l-2 1-1.9-1.9 1-2a7.6 7.6 0 0 1-.7-1.8l-2.1-.7v-2.6l2.1-.7c.2-.6.4-1.2.7-1.8l-1-2 1.9-1.9 2 1c.6-.3 1.2-.5 1.8-.7l.7-2.1h2.6z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"/>
  </svg>;
}

export function ManualIcon({ size = 18, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="8.4" stroke="currentColor" strokeWidth="1.6"/>
    <path d="M9.6 9.3a2.4 2.4 0 1 1 3.2 2.3c-.7.3-1.1.8-1.1 1.5v.4M12 16.9v.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
  </svg>;
}

export function MoreIcon({ size = 18, className }: IconProps) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="5" cy="12" r="1.8" fill="currentColor"/>
    <circle cx="12" cy="12" r="1.8" fill="currentColor"/>
    <circle cx="19" cy="12" r="1.8" fill="currentColor"/>
  </svg>;
}

export function NavigationPanelIcon({ size = 18, className, open = false }: IconProps & { open?: boolean }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M6 4h3v16H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Z" fill="currentColor" opacity={open ? ".16" : ".06"}/>
    <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" strokeWidth="1.7"/>
    <path d="M9 4v16" stroke="currentColor" strokeWidth="1.7"/>
    <path d={open ? "m15.5 9-3 3 3 3" : "m13 9 3 3-3 3"} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}
