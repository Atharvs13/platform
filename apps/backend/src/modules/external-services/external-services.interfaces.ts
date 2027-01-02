/**
 * External service adapter contracts for upcoming phases:
 * - Push Notifications (FCM HTTP v1)
 * - Payment Gateway (Razorpay / Stripe)
 */

export interface PushNotificationPayload {
  userId: string;
  title: string;
  body: string;
  data?: Record<string, string>;
}

export interface NotificationProvider {
  readonly isConfigured: boolean;
  sendPush(payload: PushNotificationPayload): Promise<{ delivered: boolean; reason?: string }>;
}

export interface PaymentOrderRequest {
  rideId: string;
  passengerId: string;
  amountInr: number;
  currency: 'INR';
}

export interface PaymentProvider {
  readonly isConfigured: boolean;
  createOrder(req: PaymentOrderRequest): Promise<{ orderId: string; status: string }>;
}

export const NOTIFICATION_PROVIDER = 'NOTIFICATION_PROVIDER';
export const PAYMENT_PROVIDER = 'PAYMENT_PROVIDER';
