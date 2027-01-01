'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { createBoard } from '@/app/actions/board-actions';
import { MAX_BOARD_DESCRIPTION_LENGTH, MAX_BOARD_TITLE_LENGTH } from '@/lib/constants';
import { focusById } from '@/lib/dom-ids';

interface CreateBoardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Id of the button that opened the dialog: focus goes back to it on close. */
  returnFocusId: string;
}

export function CreateBoardDialog({ open, onOpenChange, returnFocusId }: CreateBoardDialogProps) {
  const router = useRouter();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;

    setIsLoading(true);
    try {
      const result = await createBoard({
        title: title.trim(),
        description: description.trim() || undefined,
      });
      if (result.error) {
        toast.error(result.error);
        return;
      }

      toast.success('Board created!');
      onOpenChange(false);
      setTitle('');
      setDescription('');
      router.push(`/board/${result.data?.id}`);
    } catch (err) {
      console.error('createBoard failed:', err);
      toast.error('Failed to create board');
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focusById(returnFocusId);
        }}
      >
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>Create board</DialogTitle>
            <DialogDescription>Give your board a name to get started.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="board-title">Title *</Label>
              <Input
                id="board-title"
                placeholder="e.g. Product Roadmap"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={MAX_BOARD_TITLE_LENGTH}
                required
                autoFocus
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="board-description">Description</Label>
              <Textarea
                id="board-description"
                placeholder="What is this board for?"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={MAX_BOARD_DESCRIPTION_LENGTH}
                rows={3}
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={isLoading || !title.trim()}>
              {isLoading ? 'Creating…' : 'Create board'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
