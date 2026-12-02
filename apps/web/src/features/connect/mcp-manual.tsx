import { Link } from '@tanstack/react-router'
import { CopyBlock } from '@/components/copy-block'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { mcpHeadersCommand } from './commands'

// What an agent needs to reach the hub when nobody writes its config for it: the same details
// the reporter's `mcp` command prints.
export function McpManual({ mcpUrl, tokenKey }: { mcpUrl: string; tokenKey: string | null }) {
  return (
    <div className="space-y-3">
      <CopyBlock label="URL" value={mcpUrl} />
      <CopyBlock label="Transport" value="Streamable HTTP" />
      <CopyBlock label="Header" value={`Authorization: Bearer ${tokenKey ?? '<your token>'}`} />
      <p className="text-sm text-muted-foreground">
        The token is the one you gave connect, or a new one from the{' '}
        <Link to="/tokens" className="underline underline-offset-2">
          Tokens
        </Link>{' '}
        page. In a connected clone, this prints your header:
      </p>
      <CopyBlock value={mcpHeadersCommand(mcpUrl)} />
    </div>
  )
}

export function McpManualDialog({ mcpUrl, tokenKey }: { mcpUrl: string; tokenKey: string | null }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          Set it up yourself
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Set up the agent server yourself</DialogTitle>
          <DialogDescription>
            For an agent other than Claude Code, or a config you write by hand.
          </DialogDescription>
        </DialogHeader>
        <McpManual mcpUrl={mcpUrl} tokenKey={tokenKey} />
      </DialogContent>
    </Dialog>
  )
}
