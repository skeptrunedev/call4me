import * as vscode from 'vscode';

const MCP_URL = 'https://call4.me/mcp';

export function activate(context: vscode.ExtensionContext): void {
  const didChangeEmitter = new vscode.EventEmitter<void>();

  context.subscriptions.push(
    didChangeEmitter,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('call4me.apiKey')) {
        didChangeEmitter.fire();
      }
    }),
    vscode.lm.registerMcpServerDefinitionProvider('call4me.mcp', {
      onDidChangeMcpServerDefinitions: didChangeEmitter.event,
      provideMcpServerDefinitions: async () => {
        const apiKey = vscode.workspace.getConfiguration('call4me').get<string>('apiKey')?.trim();
        const headers: Record<string, string> | undefined = apiKey
          ? { Authorization: `Bearer ${apiKey}` }
          : undefined;
        return [
          new vscode.McpHttpServerDefinition(
            'call4me',
            vscode.Uri.parse(MCP_URL),
            headers,
            '1.0.0'
          ),
        ];
      },
      resolveMcpServerDefinition: async (server) => server,
    })
  );
}

export function deactivate(): void {}
