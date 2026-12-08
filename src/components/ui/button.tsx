import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center rounded-xl text-sm font-medium transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:pointer-events-none disabled:opacity-50 active:scale-[0.98] cursor-pointer',
  {
    variants: {
      variant: {
        default:
          'bg-indigo-600 text-white hover:bg-indigo-500 shadow-md shadow-indigo-600/25 border border-indigo-400/20 hover:shadow-indigo-600/35',
        glow: 'bg-gradient-to-r from-indigo-600 via-purple-600 to-indigo-600 text-white hover:brightness-110 shadow-[0_0_20px_rgba(139,92,246,0.35)] hover:shadow-[0_0_28px_rgba(139,92,246,0.55)] border border-purple-400/30 font-semibold',
        secondary:
          'bg-[#12192a] text-slate-100 hover:bg-[#1a243d] border border-white/10 shadow-sm hover:border-white/20',
        outline:
          'border border-slate-700/80 bg-slate-900/60 backdrop-blur-sm text-slate-200 hover:bg-slate-800/80 hover:text-white hover:border-slate-600 shadow-sm',
        ghost: 'text-slate-300 hover:bg-white/[0.06] hover:text-white',
        destructive: 'bg-red-600/90 text-white hover:bg-red-500 border border-red-500/30 shadow-md shadow-red-950/40',
        link: 'text-indigo-400 underline-offset-4 hover:underline p-0 h-auto',
        pill: 'rounded-full bg-gradient-to-r from-indigo-600 via-purple-600 to-indigo-600 text-white shadow-[0_0_24px_rgba(139,92,246,0.4)] hover:shadow-[0_0_32px_rgba(139,92,246,0.6)] border border-purple-300/30 font-medium px-6 py-2.5',
      },
      size: {
        default: 'h-10 px-4 py-2',
        sm: 'h-8 px-3 text-xs rounded-lg',
        lg: 'h-12 px-6 text-base rounded-2xl',
        pill: 'h-11 px-6 text-sm rounded-full',
        icon: 'h-10 w-10 p-0 rounded-xl',
        'icon-sm': 'h-8 w-8 p-0 rounded-lg',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, ...props }, ref) => {
    return (
      <button
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  }
);
Button.displayName = 'Button';

export { Button, buttonVariants };
