'use client';

import { useCallback, useEffect, useState } from 'react';
import { format, formatDistanceToNowStrict } from 'date-fns';
import { Check, Copy, Link2, Loader2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { addBoardMember } from '@/app/actions/board-actions';
import {
  createInvitation,
  getInvitations,
  revokeInvitation,
} from '@/app/actions/invitation-actions';
import { useBoardContext } from '@/contexts/board-context';
import { INVITATION_TTL_DAYS, effectiveExpiry } from '@/lib/invitations';
import type { Invitation } from '@prisma/client';

type LinkRole = 'EDITOR' | 'VIEWER';

interface ShareBoardDialogProps {
  boardId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function joinUrl(token: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/join/${token}`;
}

export function ShareBoardDialog({ boardId, open, onOpenChange }: ShareBoardDialogProps) {
  const { dispatch } = useBoardContext();
  const [invitations, setInvitations] = useState<Invitation[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [linkRole, setLinkRole] = useState<LinkRole>('EDITOR');
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [email, setEmail] = useState('');
  const [emailRole, setEmailRole] = useState<LinkRole>('EDITOR');
  const [adding, setAdding] = useState(false);

  // Reload the link list whenever the dialog opens. `open` is the trigger so a
  // reopen always reflects links created/revoked in another session. All state
  // writes stay inside the async continuation — a synchronous setState in the
  // effect body would trigger cascading renders (react-hooks/set-state-in-effect).
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    async function loadInvitations() {
      try {
        const result = await getInvitations(boardId);
        if (cancelled) return;
        if (result.data) {
          setInvitations(result.data);
          return;
        }
        toast.error(result.error);
      } catch (err) {
        if (cancelled) return;
        console.error('getInvitations failed:', err);
        toast.error('Failed to load invite links');
      }
      // Not an empty list: that would say there are no active links when there may be.
      setLoadFailed(true);
    }
    void loadInvitations();
    return () => {
      cancelled = true;
      setLoadFailed(false);
    };
  }, [open, boardId]);

  const handleCreate = useCallback(async () => {
    setCreating(true);
    try {
      const result = await createInvitation(boardId, { role: linkRole });
      if (result.error || !result.data) {
        toast.error(result.error ?? 'Failed to create invite link');
        return;
      }
      const created = result.data;
      setInvitations((prev) => [created, ...(prev ?? [])]);
      toast.success('Invite link created');
    } catch (err) {
      console.error('createInvitation failed:', err);
      toast.error('Failed to create invite link');
    } finally {
      setCreating(false);
    }
  }, [boardId, linkRole]);

  const handleCopy = useCallback(async (invitation: Invitation) => {
    try {
      await navigator.clipboard.writeText(joinUrl(invitation.token));
      setCopiedId(invitation.id);
      window.setTimeout(() => setCopiedId(null), 2000);
    } catch {
      toast.error('Could not copy to clipboard');
    }
  }, []);

  const handleRevoke = useCallback(async (invitationId: string) => {
    setRevoking(invitationId);
    try {
      const result = await revokeInvitation(invitationId);
      if (result.error) {
        toast.error(result.error);
        return;
      }
      setInvitations((prev) => (prev ?? []).filter((i) => i.id !== invitationId));
      toast.success('Invite link revoked');
    } catch (err) {
      console.error('revokeInvitation failed:', err);
      toast.error('Failed to revoke invite link');
    } finally {
      setRevoking(null);
    }
  }, []);

  async function handleAddByEmail(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setAdding(true);
    try {
      const result = await addBoardMember(boardId, { email: email.trim(), role: emailRole });
      if (result.error) {
        toast.error(result.error);
        return;
      }
      // The provider seeds its reducer from `board` only once, so `revalidatePath`
      // never reaches local state — dispatch, or the member waits for a resync.
      if (result.data) {
        dispatch({ type: 'ADD_MEMBER', payload: result.data });
      }
      toast.success(`${email.trim()} added to the board`);
      setEmail('');
    } catch (err) {
      console.error('addBoardMember failed:', err);
      toast.error('Failed to add member');
    } finally {
      setAdding(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Share board</DialogTitle>
          <DialogDescription>
            Invite people with a shareable link, or add an existing user by email.
          </DialogDescription>
        </DialogHeader>

        <Tabs defaultValue="link">
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="link">Invite link</TabsTrigger>
            <TabsTrigger value="email">Add by email</TabsTrigger>
          </TabsList>

          {/* Invite link */}
          <TabsContent value="link" className="space-y-4 pt-2">
            <div className="flex items-end gap-2">
              <div className="flex-1 space-y-2">
                <Label>New link role</Label>
                <Select value={linkRole} onValueChange={(v) => setLinkRole(v as LinkRole)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="EDITOR">Editor — can create and edit tasks</SelectItem>
                    <SelectItem value="VIEWER">Viewer — read-only access</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Button onClick={handleCreate} disabled={creating}>
                {creating ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <Link2 className="mr-2 h-4 w-4" />
                )}
                Create link
              </Button>
            </div>

            <p className="text-muted-foreground text-xs">
              Links expire after {INVITATION_TTL_DAYS} days.
            </p>

            <div className="space-y-2">
              <Label className="text-muted-foreground text-xs">Active links</Label>
              {loadFailed && (
                <p className="text-destructive py-4 text-center text-sm">
                  Couldn&apos;t load invite links. Close and reopen this dialog to try again.
                </p>
              )}
              {invitations === null || invitations.length === 0 ? (
                !loadFailed && (
                  <p className="text-muted-foreground py-4 text-center text-sm">
                    {invitations === null ? 'Loading…' : 'No active invite links.'}
                  </p>
                )
              ) : (
                <ul className="space-y-2">
                  {invitations.map((invitation) => {
                    const expiry = effectiveExpiry(invitation);
                    return (
                      <li key={invitation.id} className="flex flex-col gap-1 rounded-md border p-2">
                        <div className="flex items-center gap-2">
                          <Badge variant="secondary" className="shrink-0 capitalize">
                            {invitation.role.toLowerCase()}
                          </Badge>
                          <Input
                            readOnly
                            value={joinUrl(invitation.token)}
                            className="h-8 flex-1 text-xs"
                            onFocus={(e) => e.currentTarget.select()}
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 shrink-0"
                            onClick={() => handleCopy(invitation)}
                            aria-label="Copy invite link"
                          >
                            {copiedId === invitation.id ? (
                              <Check className="h-4 w-4" />
                            ) : (
                              <Copy className="h-4 w-4" />
                            )}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="text-destructive h-8 w-8 shrink-0"
                            onClick={() => handleRevoke(invitation.id)}
                            disabled={revoking === invitation.id}
                            aria-label="Revoke invite link"
                          >
                            {revoking === invitation.id ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <Trash2 className="h-4 w-4" />
                            )}
                          </Button>
                        </div>
                        <p className="text-muted-foreground text-xs" title={format(expiry, 'PPpp')}>
                          Expires {formatDistanceToNowStrict(expiry, { addSuffix: true })}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </TabsContent>

          {/* Add by email */}
          <TabsContent value="email" className="pt-2">
            <form onSubmit={handleAddByEmail} className="space-y-3">
              <p className="text-muted-foreground text-xs">
                Instantly adds someone who already has an account.
              </p>
              <div className="space-y-2">
                <Label htmlFor="share-email">Email</Label>
                <Input
                  id="share-email"
                  type="email"
                  placeholder="colleague@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label>Role</Label>
                <Select value={emailRole} onValueChange={(v) => setEmailRole(v as LinkRole)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="EDITOR">Editor — can create and edit tasks</SelectItem>
                    <SelectItem value="VIEWER">Viewer — read-only access</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Button type="submit" className="w-full" disabled={adding}>
                {adding ? 'Adding…' : 'Add member'}
              </Button>
            </form>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
