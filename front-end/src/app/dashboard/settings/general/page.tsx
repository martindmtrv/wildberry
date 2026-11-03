'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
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

interface ReceivedNotification {
  id: string;
  type: string;
  subtype?: string;
  environment?: string;
  productId?: string;
  transactionId?: string;
  originalTransactionId?: string;
  price?: number | null;
  currency?: string;
  storefront?: string;
  ownership?: string;
  receivedAt: string;
  forwardedAt?: string;
  forwardError?: string;
}

const CATEGORY_LABELS: Record<string, string> = {
  purchases: 'Purchases and new subscriptions',
  renewals: 'Renewals',
  cancellations: 'Cancellations, expirations and failed renewals',
  refunds: 'Refunds',
  other: 'Everything else (tests, price changes)',
};

const formatPrice = (price: number, currency: string) => {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(price);
  } catch {
    return `${price} ${currency}`;
  }
};

export default function NotificationsPage() {
  const [forwarding, setForwarding] = useState({ enabled: false, url: '', tag: '', categories: [] as string[] });
  const [categories, setCategories] = useState<string[]>(Object.keys(CATEGORY_LABELS));
  const [notifications, setNotifications] = useState<ReceivedNotification[]>([]);
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const { toast } = useToast();

  const fetchNotifications = async () => {
    try {
      const response = await apiClient.getNotifications({ limit: 50 });
      setNotifications(response.data || []);
      setTotal(response.meta?.total ?? 0);
    } catch (error) {
      toast({ variant: 'destructive', title: 'Error', description: 'Failed to fetch notifications' });
    } finally {
      setIsLoading(false);
    }
  };

  const fetchForwarding = async () => {
    try {
      const response = await apiClient.getForwarding();
      if (response.data) {
        const { availableCategories, ...settings } = response.data;
        setForwarding(settings);
        setCategories(availableCategories);
      }
    } catch (error) {
      toast({ variant: 'destructive', title: 'Error', description: 'Failed to fetch forwarding settings' });
    }
  };

  useEffect(() => {
    fetchForwarding();
    fetchNotifications();
  }, []);

  const toggleCategory = (category: string) =>
    setForwarding((current) => ({
      ...current,
      categories: current.categories.includes(category)
        ? current.categories.filter((item) => item !== category)
        : [...current.categories, category],
    }));

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      setIsSaving(true);
      const response = await apiClient.saveForwarding(forwarding);
      if (response.data) setForwarding(response.data);
      toast({ title: 'Saved', description: 'Forwarding settings updated' });
    } catch (error) {
      toast({
        variant: 'destructive',
        title: 'Error',
        description: error instanceof Error ? error.message : 'Failed to save forwarding settings',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleTest = async () => {
    try {
      setIsTesting(true);
      await apiClient.testForwarding({ url: forwarding.url, tag: forwarding.tag });
      toast({ title: 'Sent', description: 'Apprise accepted the test message' });
    } catch (error) {
      toast({
        variant: 'destructive',
        title: 'Test failed',
        description: error instanceof Error ? error.message : 'Could not reach Apprise',
      });
    } finally {
      setIsTesting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-3xl font-bold tracking-tight">Notifications</h2>
        <p className="text-muted-foreground">
          App Store Server Notifications received, and where they are passed on
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Forward to Apprise</CardTitle>
          <CardDescription>
            Send a message through an Apprise API server each time a notification arrives
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSave} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="appriseUrl">Apprise notify URL</Label>
              <Input
                id="appriseUrl"
                type="url"
                placeholder="http://apprise:8000/notify/mykey"
                value={forwarding.url}
                onChange={(e) => setForwarding({ ...forwarding, url: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="appriseTag">Tag (optional)</Label>
              <Input
                id="appriseTag"
                placeholder="Leave empty to notify the key's untagged services"
                value={forwarding.tag}
                onChange={(e) => setForwarding({ ...forwarding, tag: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label>Send for</Label>
              <div className="space-y-2 rounded-md border p-3">
                {categories.map((category) => (
                  <label key={category} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="h-4 w-4"
                      checked={forwarding.categories.includes(category)}
                      onChange={() => toggleCategory(category)}
                    />
                    {CATEGORY_LABELS[category] ?? category}
                  </label>
                ))}
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                className="h-4 w-4"
                checked={forwarding.enabled}
                onChange={(e) => setForwarding({ ...forwarding, enabled: e.target.checked })}
              />
              Forwarding is on
            </label>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={isSaving}>
                {isSaving ? 'Saving...' : 'Save'}
              </Button>
              <Button type="button" variant="outline" onClick={handleTest} disabled={isTesting || !forwarding.url}>
                {isTesting ? 'Sending...' : 'Send test message'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Received</CardTitle>
          <CardDescription>
            {total > notifications.length
              ? `The latest ${notifications.length} of ${total} notifications from Apple`
              : 'Every notification from Apple that passed signature verification'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Type</TableHead>
                  <TableHead>Product</TableHead>
                  <TableHead>Price</TableHead>
                  <TableHead>Transaction ID</TableHead>
                  <TableHead>Environment</TableHead>
                  <TableHead>Received</TableHead>
                  <TableHead>Forwarded</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center">
                      Loading...
                    </TableCell>
                  </TableRow>
                ) : notifications.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center">
                      Nothing received yet. Use &quot;Request a Test Notification&quot; in App Store Connect to check the webhook.
                    </TableCell>
                  </TableRow>
                ) : (
                  notifications.map((notification) => (
                    <TableRow key={notification.id}>
                      <TableCell className="font-medium">
                        {notification.type}
                        {notification.subtype && (
                          <span className="block text-xs font-normal text-muted-foreground">{notification.subtype}</span>
                        )}
                      </TableCell>
                      <TableCell>{notification.productId ?? '—'}</TableCell>
                      <TableCell className="whitespace-nowrap">
                        {notification.price != null && notification.currency ? (
                          <>
                            {formatPrice(notification.price, notification.currency)}
                            <span className="block text-xs text-muted-foreground">
                              {notification.currency}
                              {notification.storefront && ` · ${notification.storefront}`}
                            </span>
                          </>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-xs" title={`Notification ${notification.id}`}>
                        {notification.transactionId ?? '—'}
                        {notification.originalTransactionId &&
                          notification.originalTransactionId !== notification.transactionId && (
                            <span className="block text-muted-foreground">
                              original {notification.originalTransactionId}
                            </span>
                          )}
                        {notification.ownership === 'FAMILY_SHARED' && (
                          <Badge variant="secondary" className="mt-1 font-sans">
                            Family Sharing
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell>{notification.environment ?? '—'}</TableCell>
                      <TableCell>{new Date(notification.receivedAt).toLocaleString()}</TableCell>
                      <TableCell>
                        {notification.forwardedAt ? (
                          <Badge variant="success">sent</Badge>
                        ) : notification.forwardError ? (
                          <span title={notification.forwardError}>
                            <Badge variant="destructive">failed</Badge>
                            <span className="mt-1 block max-w-[16rem] text-xs text-muted-foreground">{notification.forwardError}</span>
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
