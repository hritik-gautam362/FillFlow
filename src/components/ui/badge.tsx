import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium transition-all focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
  {
    variants: {
      variant: {
        default:
          'bg-indigo-500/15 text-indigo-300 border-indigo-500/30 shadow-sm shadow-indigo-500/10',
        secondary:
          'bg-slate-800/80 text-slate-300 border-white/10 hover:border-white/20',
        destructive:
          'bg-red-500/15 text-red-400 border-red-500/30',
        success:
          'bg-emerald-500/15 text-emerald-400 border-emerald-500/30 shadow-sm shadow-emerald-500/10',
        warning:
          'bg-amber-500/15 text-amber-300 border-amber-500/30',
        purple:
          'bg-purple-500/15 text-purple-300 border-purple-500/30 shadow-sm shadow-purple-500/10',
        pro:
          'bg-gradient-to-r from-purple-600 to-indigo-600 text-white font-bold text-[10px] tracking-wide border-0 shadow-[0_0_12px_rgba(168,85,247,0.4)]',
        outline: 'text-slate-300 border-white/10 bg-slate-900/40',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <div className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}

export { Badge, badgeVariants };
