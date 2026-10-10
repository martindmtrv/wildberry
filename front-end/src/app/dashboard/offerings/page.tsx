'use client';

import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useToast } from '@/hooks/use-toast';
import apiClient from '@/lib/api/client';
import type { App, Entitlement, Offering, Product } from '@/lib/api/types';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

const emptyOffering = { name: '', appId: '', description: '', products: [] as string[], entitlements: [] as string[] };

const selectClass =
  'flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2';

export default function OfferingsPage() {
  const [offerings, setOfferings] = useState<Offering[]>([]);
  const [apps, setApps] = useState<App[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [entitlements, setEntitlements] = useState<Entitlement[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [newOffering, setNewOffering] = useState(emptyOffering);
  const { toast } = useToast();

  const fetchOfferings = async () => {
    try {
      setIsLoading(true);
      const response = await apiClient.getOfferings();
      if (response.data) {
        setOfferings(response.data.offerings || response.data);
      }
    } catch (error) {
      toast({
        variant: 'destructive',
        title: 'Error',
        description: 'Failed to fetch offerings',
      });
    } finally {
      setIsLoading(false);
    }
  };

  // What an offering is made of, for the form and to show names in the table
  const fetchCatalog = async () => {
    try {
      const [appsResponse, productsResponse, entitlementsResponse] = await Promise.all([
        apiClient.getApps({ limit: 100 }),
        apiClient.getProducts({ limit: 100 }),
        apiClient.getEntitlements({ limit: 100 }),
      ]);
      setApps(appsResponse.data?.apps || []);
      setProducts(productsResponse.data?.products || []);
      setEntitlements(entitlementsResponse.data?.entitlements || []);
    } catch (error) {
      toast({
        variant: 'destructive',
        title: 'Error',
        description: 'Failed to fetch apps, products and entitlements',
      });
    }
  };

  useEffect(() => {
    fetchOfferings();
    fetchCatalog();
  }, []);

  // IDs arrive as strings in some responses and numbers in others
  const nameOf = (items: { id: string; name: string }[], id: string | number) =>
    items.find((item) => String(item.id) === String(id))?.name ?? String(id);

  const toggle = (field: 'products' | 'entitlements', id: string) =>
    setNewOffering((offering) => ({
      ...offering,
      [field]: offering[field].includes(id)
        ? offering[field].filter((item) => item !== id)
        : [...offering[field], id],
    }));

  const handleCreateOffering = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      setIsSubmitting(true);
      await apiClient.createOffering({
        name: newOffering.name,
        appId: newOffering.appId,
        description: newOffering.description || undefined,
        products: newOffering.products,
        entitlements: newOffering.entitlements,
      });
      setIsDialogOpen(false);
      setNewOffering(emptyOffering);
      toast({ title: 'Success', description: 'Offering created successfully' });
      fetchOfferings();
    } catch (error) {
      toast({ variant: 'destructive', title: 'Error', description: 'Failed to create offering' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const appProducts = products.filter((product) => String(product.appId) === newOffering.appId);
  const appEntitlements = entitlements.filter((entitlement) => String(entitlement.appId) === newOffering.appId);

  const checklist = (
    field: 'products' | 'entitlements',
    items: { id: string; name: string }[],
    empty: string
  ) => (
    <div className="max-h-40 space-y-2 overflow-auto rounded-md border p-3">
      {!newOffering.appId ? (
        <p className="text-sm text-muted-foreground">Select an app first.</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        items.map((item) => (
          <label key={item.id} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={newOffering[field].includes(String(item.id))}
              onChange={() => toggle(field, String(item.id))}
            />
            {item.name}
          </label>
        ))
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-3xl font-bold tracking-tight">Offerings</h2>
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogTrigger asChild>
            <Button>
              <Plus className="mr-2 h-4 w-4" /> Create Offering
            </Button>
          </DialogTrigger>
          <DialogContent className="max-h-[90vh] overflow-auto sm:max-w-[425px]">
            <DialogHeader>
              <DialogTitle>Create New Offering</DialogTitle>
              <DialogDescription>Group an app&apos;s products and the entitlements they unlock.</DialogDescription>
            </DialogHeader>
            <form onSubmit={handleCreateOffering} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="name">Name</Label>
                <Input
                  id="name"
                  placeholder="default"
                  value={newOffering.name}
                  onChange={(e) => setNewOffering({ ...newOffering, name: e.target.value })}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="appId">App</Label>
                <select
                  id="appId"
                  className={selectClass}
                  value={newOffering.appId}
                  // Products and entitlements belong to one app, so changing it clears them
                  onChange={(e) => setNewOffering({ ...newOffering, appId: e.target.value, products: [], entitlements: [] })}
                  required
                >
                  <option value="">Select an app</option>
                  {apps.map((app) => (
                    <option key={app.id} value={app.id}>
                      {app.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <Label>Products</Label>
                {checklist('products', appProducts, 'This app has no products yet.')}
              </div>
              <div className="space-y-2">
                <Label>Entitlements</Label>
                {checklist('entitlements', appEntitlements, 'This app has no entitlements yet.')}
              </div>
              <div className="space-y-2">
                <Label htmlFor="description">Description (Optional)</Label>
                <Input
                  id="description"
                  value={newOffering.description}
                  onChange={(e) => setNewOffering({ ...newOffering, description: e.target.value })}
                />
              </div>
              <DialogFooter className="gap-2">
                <Button type="button" variant="outline" onClick={() => setIsDialogOpen(false)} disabled={isSubmitting}>
                  Cancel
                </Button>
                <Button type="submit" disabled={isSubmitting}>
                  {isSubmitting ? 'Creating...' : 'Create Offering'}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Products</TableHead>
              <TableHead>Entitlements</TableHead>
              <TableHead>App</TableHead>
              <TableHead>Created At</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center">
                  Loading...
                </TableCell>
              </TableRow>
            ) : offerings.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center">
                  No offerings found. Create your first offering to get started.
                </TableCell>
              </TableRow>
            ) : (
              offerings.map((offering) => (
                <TableRow key={offering.id}>
                  <TableCell className="font-medium">{offering.name}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {offering.products.map((productId, index) => (
                        <span
                          key={index}
                          className="inline-flex items-center rounded-full bg-purple-50 px-2 py-1 text-xs font-medium text-purple-700 ring-1 ring-inset ring-purple-700/10"
                        >
                          {nameOf(products, productId)}
                        </span>
                      ))}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {offering.entitlements.map((entitlementId, index) => (
                        <span
                          key={index}
                          className="inline-flex items-center rounded-full bg-green-50 px-2 py-1 text-xs font-medium text-green-700 ring-1 ring-inset ring-green-700/10"
                        >
                          {nameOf(entitlements, entitlementId)}
                        </span>
                      ))}
                    </div>
                  </TableCell>
                  <TableCell>{nameOf(apps, offering.appId)}</TableCell>
                  <TableCell>
                    {new Date(offering.createdAt).toLocaleDateString()}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
