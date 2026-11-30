"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Loader2, ExternalLink, Plus, AlertTriangle } from "lucide-react";
import { getAdminWorkspaces } from "@/lib/queries/api-client";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { WorkspaceDeleteDialog } from "@/components/admin/workspace-delete-dialog";
import { ClerkUserIdCell } from "@/components/admin/clerk-user-id-cell";
import { getClerkDashboardUserUrl } from "@/lib/clerk-dashboard-url";

type Workspace = {
  id: string;
  name: string;
  description: string | null;
  type: "mentorship" | "admin_student" | "admin_instructor";
  ownerId: string;
  owner: {
    id: string;
    email: string;
    firstName: string | null;
    lastName?: string | null;
  } | null;
  instructorId: string | null;
  instructor: { id: string; userId: string } | null;
  isPublic: boolean;
  endedAt: number | null;
  createdAt: number;
  studentImageCount: number;
  instructorImageCount: number;
};

type WorkspacesResponse = {
  items: Workspace[];
  continueCursor: string | null;
  isDone: boolean;
};

const PAGE_SIZE = 20;

export default function WorkspacesPage() {
  const [typeFilter, setTypeFilter] = useState<string>("");

  const {
    data,
    isLoading,
    isError,
    isFetchNextPageError,
    error,
    refetch,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery({
    queryKey: ["admin-workspaces", typeFilter],
    queryFn: async ({ pageParam }) => {
      const result = await getAdminWorkspaces({
        type: typeFilter || undefined,
        numItems: PAGE_SIZE,
        cursor: pageParam || undefined,
      });
      return result as WorkspacesResponse;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.isDone ? undefined : lastPage.continueCursor,
  });

  const allWorkspaces = data?.pages.flatMap((page) => page.items) || [];

  const getTypeBadge = (type: string) => {
    switch (type) {
      case "admin_student":
        return <Badge variant="default">Admin-Student</Badge>;
      case "admin_instructor":
        return <Badge variant="secondary">Admin-Instructor</Badge>;
      default:
        return <Badge variant="outline">Mentorship</Badge>;
    }
  };

  return (
    <div className="container mx-auto py-8">
      <div className="flex justify-between items-center mb-6">
        <div>
          <h1 className="text-3xl font-bold">Workspaces</h1>
          <p className="text-muted-foreground">
            Manage and view all workspaces across the platform
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" asChild>
            <Link href="/admin/workspaces/create?type=admin_student">
              <Plus className="mr-2 h-4 w-4" />
              New Admin-Student Workspace
            </Link>
          </Button>
          <Button variant="outline" asChild>
            <Link href="/admin/workspaces/create?type=admin_instructor">
              <Plus className="mr-2 h-4 w-4" />
              New Admin-Instructor Workspace
            </Link>
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle>All Workspaces</CardTitle>
              <CardDescription>
                {allWorkspaces.length} workspaces found
              </CardDescription>
            </div>
            <div className="flex gap-2">
              <Select value={typeFilter || "__all__"} onValueChange={(v) => setTypeFilter(v === "__all__" ? "" : v)}>
                <SelectTrigger className="w-[200px]">
                  <SelectValue placeholder="All Types" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__all__">All Types</SelectItem>
                  <SelectItem value="mentorship">Mentorship</SelectItem>
                  <SelectItem value="admin_student">Admin-Student</SelectItem>
                  <SelectItem value="admin_instructor">Admin-Instructor</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex justify-center py-8">
              <Loader2 className="h-8 w-8 animate-spin" />
            </div>
          ) : isError && allWorkspaces.length === 0 ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4">
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 text-destructive mt-0.5 shrink-0" />
                <div className="flex-1">
                  <p className="text-sm font-medium text-destructive">
                    Couldn&apos;t load workspaces
                  </p>
                  <p className="text-xs text-destructive/80 mt-1">
                    {error instanceof Error ? error.message : "The request failed."} This is a load
                    failure, not an empty list.
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => refetch()}>
                  Retry
                </Button>
              </div>
            </div>
          ) : (
            <>
              {/* A failed Load More must not erase pages that already loaded. */}
              {isError && (
                <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 text-destructive mt-0.5 shrink-0" />
                    <div className="flex-1">
                      <p className="text-sm text-destructive">
                        {isFetchNextPageError
                          ? `Couldn't load the next page of workspaces${
                              error instanceof Error ? `: ${error.message}` : "."
                            } The workspaces below are already loaded and still valid.`
                          : `Couldn't refresh workspaces${
                              error instanceof Error ? `: ${error.message}` : "."
                            } The workspaces below were loaded earlier and may be out of date.`}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        isFetchNextPageError ? void fetchNextPage() : void refetch()
                      }
                    >
                      Retry
                    </Button>
                  </div>
                </div>
              )}
              <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b">
                    <th className="text-left py-3 px-4 font-medium">Name</th>
                    <th className="text-left py-3 px-4 font-medium">Type</th>
                    <th className="text-left py-3 px-4 font-medium">Owner</th>
                    <th className="text-left py-3 px-4 font-medium">Instructor</th>
                    <th className="text-left py-3 px-4 font-medium">Status</th>
                    <th className="text-left py-3 px-4 font-medium">Images</th>
                    <th className="text-left py-3 px-4 font-medium">Created</th>
                    <th className="text-left py-3 px-4 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {allWorkspaces.map((workspace) => (
                    <tr key={workspace.id} className="border-b hover:bg-muted/50">
                      <td className="py-3 px-4">
                        <div className="font-medium">{workspace.name}</div>
                        {workspace.description && (
                          <div className="text-sm text-muted-foreground truncate max-w-xs">
                            {workspace.description}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">{getTypeBadge(workspace.type)}</td>
                      <td className="py-3 px-4">
                        {workspace.owner ? (
                          <div>
                            <div className="text-sm">
                              {[workspace.owner.firstName, workspace.owner.lastName]
                                .filter(Boolean)
                                .join(" ") || workspace.owner.email}
                            </div>
                            <div className="text-xs text-muted-foreground">
                              {workspace.owner.email}
                            </div>
                          </div>
                        ) : (
                          <span className="text-muted-foreground">-</span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        {workspace.instructor?.userId ? (
                          <ClerkUserIdCell
                            id={workspace.instructor.userId}
                            dashboardUrl={getClerkDashboardUserUrl(workspace.instructor.userId)}
                          />
                        ) : (
                          <span className="text-muted-foreground">-</span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        {workspace.endedAt ? (
                          <Badge variant="destructive">
                            Ended {new Date(workspace.endedAt).toLocaleDateString()}
                          </Badge>
                        ) : (
                          <Badge variant="secondary">Active</Badge>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <div className="text-sm">
                          <span className="text-muted-foreground">S:</span> {workspace.studentImageCount}
                          <span className="text-muted-foreground ml-2">I:</span> {workspace.instructorImageCount}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        {workspace.createdAt ? (
                          <span className="text-sm">
                            {new Date(workspace.createdAt).toLocaleDateString()}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">-</span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex gap-1">
                          <Button variant="ghost" size="sm" asChild>
                            <Link href={`/admin/workspaces/${workspace.id}`}>
                              <ExternalLink className="h-4 w-4" />
                            </Link>
                          </Button>
                          <WorkspaceDeleteDialog
                            workspaceId={workspace.id}
                            workspaceName={workspace.name}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                  {allWorkspaces.length === 0 && (
                    <tr>
                      <td colSpan={7} className="text-center py-8 text-muted-foreground">
                        No workspaces found
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              </div>
            </>
          )}
          {hasNextPage && (
            <div className="flex justify-center py-4">
              <Button
                variant="outline"
                onClick={() => fetchNextPage()}
                disabled={isFetchingNextPage}
              >
                {isFetchingNextPage ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Loading more...
                  </>
                ) : (
                  "Load More"
                )}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
