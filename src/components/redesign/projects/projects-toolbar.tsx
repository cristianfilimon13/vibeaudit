"use client";

import Link from "next/link";
import { LayoutGrid, List, Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function ProjectsToolbar({
  search,
  onSearch,
  view,
  onView,
  visible,
  total,
}: {
  search: string;
  onSearch: (value: string) => void;
  view: "cards" | "table";
  onView: (view: "cards" | "table") => void;
  visible: number;
  total: number;
}) {
  return (
    <div className="flex flex-col gap-3 md:flex-row md:items-center">
      <div className="relative flex-1">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={search}
          onChange={(event) => onSearch(event.target.value)}
          aria-label="Search projects"
          placeholder="Search projects by name or path…"
          className="pl-9 font-mono"
        />
      </div>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant={view === "cards" ? "default" : "outline"}
          aria-pressed={view === "cards"}
          onClick={() => onView("cards")}
        >
          <LayoutGrid className="h-3.5 w-3.5" />
          Cards
        </Button>
        <Button
          type="button"
          size="sm"
          variant={view === "table" ? "default" : "outline"}
          aria-pressed={view === "table"}
          onClick={() => onView("table")}
        >
          <List className="h-3.5 w-3.5" />
          Table
        </Button>
        <Button asChild size="sm">
          <Link href="/projects/new">
            <Plus className="h-3.5 w-3.5" />
            New project
          </Link>
        </Button>
      </div>
    </div>
  );
}
