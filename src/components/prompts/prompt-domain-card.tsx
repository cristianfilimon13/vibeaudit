"use client";

import { useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PromptEditor } from "./prompt-editor";
import { DOMAIN_META } from "@/lib/domain-labels";

interface PromptDomainCardProps {
  projectId: string;
  auditPromptId: string;
  domain: string;
  name: string;
  baseContent: string;
  adaptedContent: string | null;
  initialUserContent: string | null;
}

export function PromptDomainCard({
  projectId,
  auditPromptId,
  domain,
  name,
  baseContent,
  adaptedContent,
  initialUserContent,
}: PromptDomainCardProps) {
  const [userContent, setUserContent] = useState(initialUserContent);
  const domainLabel = DOMAIN_META[domain]?.label ?? name;
  const isCustom = Boolean(userContent);
  const hasAdapted = Boolean(adaptedContent);

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <CardTitle className="text-base">{domainLabel}</CardTitle>
          <div className="flex gap-1.5">
            {isCustom && (
              <Badge variant="default" className="text-xs">
                Custom
              </Badge>
            )}
            {hasAdapted && !isCustom && (
              <Badge variant="secondary" className="text-xs">
                AI Generated
              </Badge>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <Tabs defaultValue="edit">
          <TabsList className="mb-3">
            <TabsTrigger value="edit">Edit</TabsTrigger>
            {adaptedContent && (
              <TabsTrigger value="ai">AI Generated</TabsTrigger>
            )}
            <TabsTrigger value="base">Base Template</TabsTrigger>
          </TabsList>

          <TabsContent value="edit">
            <PromptEditor
              projectId={projectId}
              auditPromptId={auditPromptId}
              initialUserContent={userContent}
              onSaved={setUserContent}
            />
          </TabsContent>

          {adaptedContent && (
            <TabsContent value="ai">
              <pre className="whitespace-pre-wrap font-mono text-xs bg-muted rounded p-4 max-h-[400px] overflow-auto">
                {adaptedContent}
              </pre>
            </TabsContent>
          )}

          <TabsContent value="base">
            <pre className="whitespace-pre-wrap font-mono text-xs bg-muted rounded p-4 max-h-[400px] overflow-auto">
              {baseContent}
            </pre>
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}
