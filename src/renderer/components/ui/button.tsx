import { forwardRef, type ButtonHTMLAttributes } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'

// Every variant carries a 1px border (transparent unless outline) so all of
// them share one box size at a given `size`.
export const buttonVariants = cva(
  'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-transparent font-[600] outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:border-transparent disabled:bg-muted disabled:text-[var(--text-muted)] aria-disabled:cursor-default aria-disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'bg-primary-fill text-primary-foreground hover:bg-primary-fill-hover',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/70',
        ghost: 'bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground',
        destructive: 'bg-destructive-fill text-destructive-foreground hover:bg-destructive-fill/85',
        outline: 'border-border bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground',
        'destructive-outline': 'border-destructive/60 bg-transparent text-destructive hover:bg-destructive/10',
      },
      size: {
        default: 'h-9 px-4 text-[13px]',
        sm: 'h-7 px-2.5 text-[12px]',
        lg: 'h-10 px-5 text-[14px]',
        // The spacing scale is rem on a 13px root, so `size-7` is 22.75px. Icon
        // buttons use whole even pixels, or their icon cannot sit in the centre.
        icon: 'size-[30px]',
        /** 24px round icon button, for compact toolbars like the composer. */
        'icon-round': 'size-[24px] rounded-full p-0',
        /** 18px square icon button, for inline row actions. */
        'icon-xs': 'size-[18px] p-0',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
)

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, type = 'button', ...props }, ref) => {
    const Comp = asChild ? Slot : 'button'
    return (
      <Comp
        ref={ref}
        type={asChild ? undefined : type}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      />
    )
  },
)
Button.displayName = 'Button'
