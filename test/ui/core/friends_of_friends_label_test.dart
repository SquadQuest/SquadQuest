import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../mocks.dart';

import 'package:squadquest/ui/core/widgets/event_card.dart';
import 'package:squadquest/ui/event/widgets/event_info.dart';

void main() {
  testWidgets('event card names the friends-of-friends level', (tester) async {
    await tester.pumpWidget(buildMockEnvironment(Scaffold(
        body: EventCard(event: mockFriendsOfFriendsEvent, onTap: () {}))));
    await tester.pumpAndSettle();

    expect(find.byTooltip('Friends of friends'), findsOneWidget);
    expect(find.byIcon(Icons.diversity_3), findsOneWidget);
    expect(find.byIcon(Icons.people), findsNothing);
  });

  testWidgets('event info names the friends-of-friends level', (tester) async {
    await tester.pumpWidget(buildMockEnvironment(Scaffold(
        body: CustomScrollView(
            slivers: [EventInfo(event: mockFriendsOfFriendsEvent)]))));
    await tester.pumpAndSettle();

    expect(find.text('Friends of friends'), findsOneWidget);
    expect(find.byIcon(Icons.diversity_3), findsOneWidget);
  });
}
