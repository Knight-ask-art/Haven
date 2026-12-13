import React, { useRef } from "react"
import { Search, X } from "lucide-react"
import { cn } from "@/lib/utils"

export interface SearchBarProps {
  inputRef?: React.Ref<HTMLInputElement>
  value?: string
  onChange?: (e: React.ChangeEvent<HTMLInputElement>) => void
  /** 输入法组合态变化：组词开始为 true，compositionEnd 为 false。 */
  onCompositionChange?: (composing: boolean, value: string) => void
  onSearch?: () => void
  onClear?: () => void
  onFocus?: () => void
  onBlur?: () => void
  placeholder?: string
  ariaLabel?: string
  className?: string
  disabled?: boolean
  leadingControl?: React.ReactNode
}

export function SearchBar({
  inputRef,
  value,
  onChange,
  onCompositionChange,
  onSearch,
  onClear,
  onFocus,
  onBlur,
  placeholder = "搜搜动漫或影视",
  ariaLabel,
  className,
  disabled = false,
  leadingControl,
}: SearchBarProps) {
  // 组合态以原生事件为准：Enter/Escape 守卫要比 React 状态更早生效。
  const composingRef = useRef(false)
  return (
    <div className={cn("flex items-center gap-2 sm:gap-3 w-full", className)}>
      {leadingControl}
      <div className="relative min-w-0 flex-1 group">
        <div className="absolute inset-y-0 left-0 pl-6 flex items-center pointer-events-none">
          <Search className="w-5 h-5 text-muted-foreground transition-colors group-focus-within:text-primary" />
        </div>
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={onChange}
          onFocus={onFocus}
          onBlur={onBlur}
          placeholder={placeholder}
          aria-label={ariaLabel}
          disabled={disabled}
          onCompositionStart={(event) => {
            composingRef.current = true
            onCompositionChange?.(true, event.currentTarget.value)
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false
            onCompositionChange?.(false, event.currentTarget.value)
          }}
          onKeyDown={(event) => {
            // IME 上的 Enter/Escape 属于候选框：不提交、不清空。
            if (composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            if (event.key === "Enter") onSearch?.()
            if (event.key === "Escape" && value) onClear?.()
          }}
          className={cn(
            "w-full pl-[56px] pr-[52px] h-[56px] md:h-[64px] rounded-full bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/5",
            "text-base md:text-lg text-foreground placeholder:text-muted-foreground",
            "shadow-sm transition-all duration-300",
            "focus:outline-none focus:ring-4 focus:ring-primary/20 focus:border-primary/30 focus:shadow-md disabled:cursor-not-allowed disabled:opacity-60"
          )}
        />
        {value && !disabled ? (
          <button
            type="button"
            onClick={onClear}
            className="absolute right-[16px] top-1/2 flex h-[32px] w-[32px] -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            title="清空搜索"
            aria-label="清空搜索"
          >
            <X className="h-[16px] w-[16px]" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <button 
        type="button"
        onClick={onSearch}
        disabled={disabled}
        className="hidden h-[44px] shrink-0 items-center justify-center rounded-[12px] px-[16px] font-medium text-muted-foreground transition-colors hover:bg-black/5 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 sm:inline-flex dark:hover:bg-white/10"
      >
        搜索
      </button>
    </div>
  )
}
