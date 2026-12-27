import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../mocks.dart';

import 'package:squadquest/controllers/instances.dart';
import 'package:squadquest/models/instance.dart';
import 'package:squadquest/ui/event_form/event_form_screen.dart';

/// Opens the form on the friends-of-friends mock event, picks [choice] if
/// given, and returns what the form saves.
Future<Instance> _editAndSave(WidgetTester tester, {String? choice}) async {
  // tall enough to build the whole form, submit button included
  tester.view.physicalSize = const Size(1200, 4800);
  tester.view.devicePixelRatio = 2;
  addTearDown(tester.view.reset);

  await tester.pumpWidget(buildMockEnvironment(
      EventEditScreen(instanceId: mockFriendsOfFriendsEvent.id!)));
  await tester.pumpAndSettle();

  // the stored pair loads as the matching choice
  expect(_selected(tester), InstanceAudience.friendsOfFriends);

  if (choice != null) {
    await tester.tap(find.widgetWithText(ListTile, choice));
    await tester.pumpAndSettle();
  }

  await tester.tap(find.text('Save Changes'));
  await tester.pumpAndSettle();

  final container =
      ProviderScope.containerOf(tester.element(find.byType(EventEditScreen)));
  return (container.read(instancesProvider.notifier) as MockInstancesController)
      .savedInstance!;
}

InstanceAudience? _selected(WidgetTester tester) => tester
    .widgetList<RadioListTile<InstanceAudience>>(
        find.byType(RadioListTile<InstanceAudience>))
    .first
    // ignore: deprecated_member_use
    .groupValue;

void main() {
  testWidgets('offers four levels, from most to least restricted',
      (tester) async {
    await tester.pumpWidget(buildMockEnvironment(const EventEditScreen()));
    await tester.pumpAndSettle();

    final tiles = tester.widgetList<RadioListTile<InstanceAudience>>(
        find.byType(RadioListTile<InstanceAudience>));

    expect(tiles.map((tile) => (tile.title as Text).data),
        ['Private', 'Friends', 'Friends of friends', 'Public']);
    expect(tiles.map((tile) => tile.value), InstanceAudience.values);
    expect(find.text('Your friends and their friends can see this event'),
        findsOneWidget);
    expect(find.byIcon(Icons.diversity_3), findsOneWidget);

    // new events still start as friends-only
    expect(_selected(tester), InstanceAudience.friends);
  });

  testWidgets('saving without touching the level keeps the flag',
      (tester) async {
    final saved = await _editAndSave(tester);

    expect(saved.visibility, InstanceVisibility.friends);
    expect(saved.friendsOfFriends, isTrue);
  });

  for (final (choice, visibility) in [
    ('Private', InstanceVisibility.private),
    ('Friends', InstanceVisibility.friends),
    ('Public', InstanceVisibility.public),
  ]) {
    testWidgets('choosing $choice clears the flag', (tester) async {
      final saved = await _editAndSave(tester, choice: choice);

      expect(saved.visibility, visibility);
      expect(saved.friendsOfFriends, isFalse);
    });
  }
}
