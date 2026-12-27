import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'package:squadquest/models/instance.dart';

class FormVisibilityPicker extends ConsumerStatefulWidget {
  final String labelText;
  final InstanceAudience? initialValue;
  final StateProvider<InstanceAudience?>? valueProvider;
  final ValueChanged<InstanceAudience>? onChanged;

  const FormVisibilityPicker({
    super.key,
    this.labelText = 'Event Visibility',
    this.initialValue,
    this.valueProvider,
    this.onChanged,
  }) : assert(initialValue == null || valueProvider == null,
            'Cannot provide both initialValue and valueProvider.');

  @override
  ConsumerState<FormVisibilityPicker> createState() =>
      _FormVisibilityPickerState();
}

class _FormVisibilityPickerState extends ConsumerState<FormVisibilityPicker> {
  StateProvider<InstanceAudience?>? _valueProvider;

  void _onValueChanged(InstanceAudience? value) {
    if (value != null &&
        widget.onChanged != null &&
        value != ref.read(_valueProvider!)) {
      widget.onChanged!(value);
    }

    ref.read(_valueProvider!.notifier).state = value;
  }

  @override
  void initState() {
    super.initState();

    _valueProvider = widget.valueProvider ??
        StateProvider<InstanceAudience?>((ref) => widget.initialValue);
  }

  @override
  Widget build(BuildContext context) {
    final InstanceAudience? value = ref.watch(_valueProvider!);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisAlignment: MainAxisAlignment.spaceAround,
      children: [
        ...[
          if (widget.labelText.isNotEmpty)
            Text(
              widget.labelText,
              style: Theme.of(context).inputDecorationTheme.floatingLabelStyle,
            ),
        ],
        RadioListTile<InstanceAudience>(
          secondary: audienceIcons[InstanceAudience.private],
          title: const Text('Private'),
          subtitle: const Text('Only people you invite can see this event'),
          value: InstanceAudience.private,
          groupValue: value,
          onChanged: _onValueChanged,
          visualDensity: VisualDensity.compact,
        ),
        RadioListTile<InstanceAudience>(
          secondary: audienceIcons[InstanceAudience.friends],
          title: const Text('Friends'),
          subtitle: const Text('Only your friends can see this event'),
          value: InstanceAudience.friends,
          groupValue: value,
          onChanged: _onValueChanged,
          visualDensity: VisualDensity.compact,
        ),
        RadioListTile<InstanceAudience>(
          secondary: audienceIcons[InstanceAudience.friendsOfFriends],
          title: const Text('Friends of friends'),
          subtitle:
              const Text('Your friends and their friends can see this event'),
          value: InstanceAudience.friendsOfFriends,
          groupValue: value,
          onChanged: _onValueChanged,
          visualDensity: VisualDensity.compact,
        ),
        RadioListTile<InstanceAudience>(
          secondary: audienceIcons[InstanceAudience.public],
          title: const Text('Public'),
          subtitle: const Text('Anyone can see this event'),
          value: InstanceAudience.public,
          groupValue: value,
          onChanged: _onValueChanged,
          visualDensity: VisualDensity.compact,
        )
      ],
    );
  }
}
