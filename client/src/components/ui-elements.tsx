import * as React from "react"
import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-xl border border-white/5 bg-card/60 backdrop-blur-md shadow-lg",
        className
      )}
      {...props}
    />
  )
}

export function Badge({ 
  className, 
  variant = "default", 
  ...props 
}: React.HTMLAttributes<HTMLDivElement> & { variant?: "default" | "success" | "danger" | "warning" | "outline" }) {
  const variants = {
    default: "bg-primary/20 text-primary border-primary/30",
    success: "bg-[hsl(var(--success))]/20 text-[hsl(var(--success))] border-[hsl(var(--success))]/30",
    danger: "bg-[hsl(var(--danger))]/20 text-[hsl(var(--danger))] border-[hsl(var(--danger))]/30",
    warning: "bg-[hsl(var(--warning))]/20 text-[hsl(var(--warning))] border-[hsl(var(--warning))]/30",
    outline: "bg-transparent text-muted-foreground border-border",
  }

  return (
    <div
      className={cn(
        "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors font-mono",
        variants[variant],
        className
      )}
      {...props}
    />
  )
}

export function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { 
  variant?: "default" | "outline" | "ghost" | "primary",
  size?: "default" | "sm" | "icon"
}) {
  const variants = {
    default: "bg-secondary text-secondary-foreground hover:bg-secondary/80",
    primary: "bg-primary text-primary-foreground hover:bg-primary/90 shadow-lg shadow-primary/25",
    outline: "border border-border bg-transparent hover:bg-accent text-foreground",
    ghost: "bg-transparent hover:bg-accent text-foreground",
  }
  
  const sizes = {
    default: "h-10 px-4 py-2",
    sm: "h-8 rounded-md px-3 text-xs",
    icon: "h-10 w-10 justify-center",
  }

  return (
    <button
      className={cn(
        "inline-flex items-center rounded-lg font-medium transition-all duration-200 active:scale-95 disabled:opacity-50 disabled:pointer-events-none",
        variants[variant],
        sizes[size],
        className
      )}
      {...props}
    />
  )
}
